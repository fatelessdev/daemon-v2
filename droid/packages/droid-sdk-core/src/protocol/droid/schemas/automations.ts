import z from 'zod';

import { REMOTE_RUN_TARGETS } from './constants';
import { validateSandboxEnvironmentTargetAliases } from '../../shared/schemas';

// Tool input schemas must serialize to a JSON Schema with a top-level
// `type: "object"` (the LLM tool-calling APIs reject root-level `anyOf`).
// We therefore model the local/remote variants as a single flat object keyed
// on `executionLocation` and enforce the per-variant required fields with
// `superRefine` instead of a discriminated union.
//
// `executionLocation` selects which computer runs the automation:
//   local → this machine's daemon filesystem automation store
//   remote → a cloud automation (v0 API) that runs on a registered computer,
//            Factory-managed or self-hosted, or on a fresh computer from an
//            execution template
const ExecutionLocationSchema = z.enum(['local', 'remote']);
const AutomationStatusSchema = z.enum(['active', 'paused']);
export const AutomationTriggerSchema = z.enum([
  'schedule',
  'webhook',
  'slack',
  'automation',
]);
// String twins of `AutomationPrivacyLevel` / `SlackAutomationSessionPrivacy` /
// `SlackMessageSource` / `AutomationTemplateId` in @factory/common, which this
// package does not depend on. The CLI maps them back to the enums before the
// create request.
const AutomationPrivacyLevelSchema = z.enum(['private', 'organization']);
const AutomationSessionPrivacySchema = z.enum(['private', 'team']);
const SlackMessageSourceSchema = z.enum(['anyone', 'humans', 'bots']);
export type SlackMessageSourceInput = z.infer<typeof SlackMessageSourceSchema>;
const AutomationTemplateSchema = z.enum(['incident-response']);
/**
 * Triggers these tools can configure. Narrower than the API's
 * `AutomationTriggerType`, which also covers CI automations that are
 * configured from a repository install instead.
 */
export type AutomationTrigger = z.infer<typeof AutomationTriggerSchema>;
const AutomationIdSchema = z.string().trim().min(1);
const PromptSchema = z.string().trim().min(1);
const SlackListEntrySchema = z.string().trim().min(1);
// Mirrors the backend's per-automation cap on wildcard channel rules
// (`SLACK_CHANNEL_PATTERN_MAX_COUNT`), which this package cannot import.
const SLACK_CHANNEL_PATTERN_MAX_COUNT = 25;
// Mirror the backend's webhook dispatch budget bounds
// (`AUTOMATION_WEBHOOK_DEFAULT_MAX_RUNS_PER_HOUR` / `AUTOMATION_WEBHOOK_MAX_RUNS_PER_HOUR_CEILING`).
const WEBHOOK_DEFAULT_MAX_RUNS_PER_HOUR = 10;
const WEBHOOK_MAX_RUNS_PER_HOUR_CEILING = 60;
const WebhookMaxRunsPerHourSchema = z
  .number()
  .int()
  .min(1)
  .max(WEBHOOK_MAX_RUNS_PER_HOUR_CEILING);
// Fields that only mean something on a Slack trigger, checked as a set so a
// non-Slack create names every stray one instead of the first.
const SLACK_ONLY_CREATE_FIELDS = [
  'slackChannels',
  'slackChannelPatterns',
  'messageSource',
  'keywords',
  'excludedKeywords',
  'excludedAuthors',
  'templateId',
] as const;
/**
 * The create fields a channel choice may carry: the two that select it
 * (`trigger` must be Slack), the one that defaults, and the picker's search
 * text. Anything else describes an automation, which the choice would
 * silently not create.
 */
const CHOOSE_SLACK_CHANNELS_CREATE_FIELDS: ReadonlySet<string> = new Set([
  'executionLocation',
  'trigger',
  'status',
  'chooseSlackChannels',
  'nameFilter',
]);
const SlackChannelNameFilterSchema = z
  .string()
  .trim()
  .min(1)
  .optional()
  .describe(
    'With chooseSlackChannels only: case-insensitive substring of the channel name (e.g. "incident"), pre-filled into the picker\'s search box (the user can change it) or used to filter the returned list. Not a glob: wildcard channel rules are typed inputs (slackChannelPatterns), not chosen here.'
  );
const WEBHOOK_ONLY_CREATE_FIELDS = ['payloadRegex', 'maxRunsPerHour'] as const;
const WEBHOOK_EDIT_FIELDS = [
  'payloadRegex',
  'maxRunsPerHour',
  'rotateWebhookSecret',
] as const;
/**
 * The first webhook-only field an edit actually requests, in schema order.
 * `rotateWebhookSecret: false` asks for nothing, so it does not count. Shared
 * by the input refinement and the CLI service so "what counts as a webhook
 * edit" has one owner.
 */
export function requestedWebhookEditField(input: {
  payloadRegex?: string;
  maxRunsPerHour?: number;
  rotateWebhookSecret?: boolean;
}): (typeof WEBHOOK_EDIT_FIELDS)[number] | undefined {
  return WEBHOOK_EDIT_FIELDS.find(
    (field) => input[field] !== undefined && input[field] !== false
  );
}
// Keywords match case-insensitively at run time and channel names are
// case-insensitive in Slack, so two spellings of one entry are one entry. A
// channel may also be given as `#name` or `name`; a keyword's leading `#` is
// part of the phrase.
function normalizeSlackListEntry(entry: string, isChannel: boolean): string {
  const lowered = entry.trim().toLowerCase();
  return isChannel ? lowered.replace(/^#/, '') : lowered;
}
// Not trimmed: whitespace is significant inside a regex, so a filter of
// `deploy ` must not silently become `deploy` and start matching bodies the
// caller excluded.
const PayloadRegexSchema = z.string();
// Mirror the backend's chain limits (`MAX_NEXT_AUTOMATION_IDS` and
// `MAX_CHAIN_DEPTH` in @factory/common), which this package cannot import.
const MAX_NEXT_AUTOMATION_IDS = 5;
const MAX_CHAIN_DEPTH = 5;
// A chained automation's sources: the automations whose runs start it. The
// backend writes the reverse edge onto each source's read-only
// `nextAutomationIds`. Duplicates are rejected rather than collapsed so a
// caller that pasted the same id twice learns about it instead of getting a
// list shorter than the one it sent.
const TriggeredByAutomationIdsSchema = z
  .array(AutomationIdSchema.max(128))
  .max(MAX_NEXT_AUTOMATION_IDS)
  .refine((ids) => new Set(ids).size === ids.length, {
    message: 'triggeredByAutomationIds must not contain duplicates.',
  });

// Shared-session delivery: every run is a message into one existing session,
// whose own computer or host runs it.
const DELIVER_TO_SESSION_DESCRIPTION =
  'Deliver every run into this existing session instead of a new session per run. Use "current" for the session you are in. The run happens wherever that session lives. The session keeps its own autonomy, model and tools, so runs may wait for permission. Cannot be combined with computerId, computerName, environmentId, environmentName or a Slack trigger.';
const DELIVER_TO_SESSION_CONFLICTING_FIELDS = [
  'computerId',
  'computerName',
  'environmentId',
  'environmentName',
] as const;

function requireField(
  ctx: z.RefinementCtx,
  field: string,
  message: string
): void {
  ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field], message });
}

// Mirrors the backend's create/update rejection
// (`assertCompilablePayloadRegex`) so the CLI's tool-input preflight, which
// runs this schema before dispatch, answers an uncompilable filter without
// the round trip. The backend's 400, which also names the field, remains the
// backstop for callers that skip the preflight.
function isCompilableRegex(pattern: string): boolean {
  try {
    void new RegExp(pattern);
    return true;
  } catch {
    return false;
  }
}

// CreateAutomation
export const AutomationCreateToolInputSchema = z
  .object({
    executionLocation: ExecutionLocationSchema.default('local').describe(
      `Where the automation runs: "local" creates a local filesystem automation on this machine; "remote" creates a cloud automation that targets ${REMOTE_RUN_TARGETS} (ListComputers lists the computers and the environments; an environment provisions a fresh computer for every run). Webhook, Slack, and automation triggers are always "remote"; do not ask the user about execution location for those triggers.`
    ),
    name: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .optional()
      .describe(
        'Display name for the automation. Required unless templateId supplies a preset name.'
      ),
    trigger: AutomationTriggerSchema.optional()
      .default('schedule')
      .describe(
        'What starts a run: "schedule" fires on a cadence; "webhook" fires when an HTTP POST reaches the automation\'s own receiver URL; "slack" fires when a message is posted in the given Slack channels; "automation" (a chained automation) fires only when a run of one of the automations in its triggeredByAutomationIds ends. Pick "webhook" when the work should follow an external event the user cannot put on a clock (a deploy finishing, an alert firing, a ticket or PR changing state, a vendor callback), "slack" when it should follow channel traffic (incident channels, alert feeds, support requests), "automation" when the user asks for a chained automation or one that should only ever run as the next step after another automation, and "schedule" when it should follow the clock (daily reports, weekly maintenance, periodic audits). Webhook, Slack, and automation automations are remote-only; a webhook URL and secret are returned once, at creation.'
      ),
    schedule: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        'A 5-field cron expression for local automations, or a 5-field cron expression/natural-language cadence for remote automations. Required when trigger is "schedule", and rejected for the other triggers.'
      ),
    triggeredByAutomationIds:
      TriggeredByAutomationIdsSchema.optional().describe(
        // The nested Script reference renders only the first paragraph (cut at
        // 320 characters), and the chain limits must survive that cut.
        `Ids of up to ${MAX_NEXT_AUTOMATION_IDS} cloud automations whose runs start this one, completed or failed; accepted on any remote create, not only trigger "automation". Each must have the same owner, be a schedule, webhook, or chained automation the user can edit, and start fewer than ${MAX_NEXT_AUTOMATION_IDS} others. No loops, and no chain over ${MAX_CHAIN_DEPTH} automations deep.

A chained automation runs only after one of its sources; a schedule, webhook, or Slack automation keeps its own trigger and also runs after them. Depth counts the automation that starts the chain.`
      ),
    passUpstreamContext: z
      .boolean()
      .optional()
      .describe(
        "Whether runs started by upstream automations receive the source run's outcome and final message, fenced after this automation's instructions as untrusted data. Defaults to true; pass false to opt out, including before any sources are selected. Only for remote automations."
      ),
    payloadRegex: PayloadRegexSchema.optional().describe(
      'Optional JavaScript regular expression tested against the raw body of each delivery; non-matching deliveries are recorded and dropped without starting a run. Omit to run on every delivery. Webhook automations only.'
    ),
    maxRunsPerHour: WebhookMaxRunsPerHourSchema.optional().describe(
      `Most runs webhook deliveries may start per clock hour, from 1 to ${WEBHOOK_MAX_RUNS_PER_HOUR_CEILING}; deliveries past it are recorded as capped and do not start a run. Omit for the default of ${WEBHOOK_DEFAULT_MAX_RUNS_PER_HOUR}. Webhook automations only.`
    ),
    prompt: PromptSchema.optional().describe(
      'Agent instructions to run on each scheduled tick, each webhook delivery that passes the filter, or each Slack message that passes the filters. Required unless templateId supplies a preset prompt.'
    ),
    slackChannels: z
      .array(SlackListEntrySchema)
      .max(50)
      .optional()
      .describe(
        'Slack channels that trigger this automation, by name ("#eng-oncall" or "eng-oncall") or channel id ("C0123...", as returned by chooseSlackChannels). Names are resolved against the channels the Factory Slack app can see; an unknown or ambiguous name fails with candidates. Slack trigger only. At least one of slackChannels or slackChannelPatterns is required.'
      ),
    chooseSlackChannels: z
      .boolean()
      .optional()
      .describe(
        'Set to true to have the user choose the channels of a Slack automation; creates nothing. May be combined only with trigger "slack", executionLocation "remote", and nameFilter. Returns the user\'s picker selection in the interactive terminal, otherwise the channels the Factory Slack app can see (name, id, public or private).'
      ),
    nameFilter: SlackChannelNameFilterSchema,
    slackChannelPatterns: z
      .array(SlackListEntrySchema)
      .max(SLACK_CHANNEL_PATTERN_MAX_COUNT)
      .optional()
      .describe(
        'Wildcard channel-name rules such as "incident-*". A rule covers every channel the Factory Slack app can see whose name matches, both channels that already exist (activated when the automation is saved) and channels created later. Tell the user which existing channels a pattern will match before creating. Slack trigger only.'
      ),
    messageSource: SlackMessageSourceSchema.optional().describe(
      'Which senders trigger a run: "anyone" (default), "humans", or "bots". Slack trigger only.'
    ),
    keywords: z
      .array(SlackListEntrySchema)
      .max(50)
      .optional()
      .describe(
        'Only messages containing at least one of these phrases trigger a run. Omit to trigger on every message. Slack trigger only.'
      ),
    excludedKeywords: z
      .array(SlackListEntrySchema)
      .max(50)
      .optional()
      .describe(
        'Messages containing any of these phrases never trigger a run. Exclusions beat keywords. Slack trigger only.'
      ),
    excludedAuthors: z
      .array(SlackListEntrySchema)
      .max(50)
      .optional()
      .describe(
        'Senders whose messages never trigger a run: a Slack member id, a bot id, or a bot display name. Slack trigger only.'
      ),
    templateId: AutomationTemplateSchema.optional().describe(
      'Apply a template preset. "incident-response" (Slack trigger only) sets: name "Incident Response" when no name is given, the built-in incident prompt when no prompt is given, messageSource "bots", and sessionPrivacy "team"; explicit inputs override each preset value.'
    ),
    model: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        'Optional model for run sessions. Accepts a model id, a model display name, or "cheapest" to pin the lowest-cost available model (good for mechanical scheduled work). Names are resolved against the live model catalog; an unrecognized name fails with the available models listed. Omit to use the default model. A pin the run target cannot resolve falls back to the default at run time.'
      ),
    reasoningEffort: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        'Optional reasoning effort for run sessions (e.g. "low", "medium", "high"). Unsupported values are clamped to the model default at run time. Omit to use the model default.'
      ),
    status: AutomationStatusSchema.optional()
      .default('active')
      .describe(
        'Initial status. Use "paused" when creating an automation for a draft Software Factory workstream.'
      ),
    description: z
      .string()
      .trim()
      .max(1024)
      .optional()
      .describe('Optional description.'),
    visualization_instruction: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        'Optional visualization guidance, folded into the run prompt as a "## Visualization" section.'
      ),
    memory_instruction: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        'Optional memory guidance, folded into the run prompt as a "## Memory & Evolution" section.'
      ),
    computerId: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        `ID of the computer the automation runs on, Factory-managed or self-hosted, as listed by ListComputers. Remote scheduled, webhook, and automation-triggered automations require exactly one of computerId, computerName, environmentId, or environmentName. Slack automations follow the same rule: they have no default target, so one without a target never runs. A temporary computer provisioned from a Factory Environment (such as the one an Environment-launched session runs on) is replaced by its Environment, so each run starts on a fresh computer; this replacement does not apply when the automation delivers its runs into an existing session, which always runs on the computer that session is on. An automation-triggered automation may target ${REMOTE_RUN_TARGETS}; only an automation that lives on an unregistered local machine cannot be chained.`
      ),
    computerName: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        'Name of the computer the automation runs on, Factory-managed or self-hosted, resolved to its ID at creation time (ListComputers lists the names). Same target rules as computerId; if the name matches multiple computers, ask the user which one to use and retry with its computerId.'
      ),
    environmentId: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        'ID of the Factory Environment used for a fresh computer on every remote run. ListComputers lists environments; unrelated to prompt preset templateId.'
      ),
    environmentName: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        'Factory Environment name, resolved to an ID at creation. Schedule, webhook, Slack, and automation triggers only.'
      ),
    executionTemplateId: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        'ID of the environment used to provision a fresh Computer for every remote automation run (ListComputers lists the available environments). Schedule, webhook, Slack, and automation triggers only. Unrelated to templateId, which applies a prompt preset.'
      ),
    executionTemplateName: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        "Same as executionTemplateId, but by the environment's name as the user says it (for example 'factory-eng'); resolved to its id at creation time. Use this when the user wants an automation to run on a template, image, or fresh machine. Schedule, webhook, Slack, and automation triggers only."
      ),
    runAsServiceAccountId: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        'Run the automation under this service account (by id) instead of the current user (requires Manager role or higher). Remote automations only, on any trigger (schedule, webhook, Slack, or automation): target one of the service account\'s own computers (see ListComputers with serviceAccountId) or a Factory Environment (environmentId / environmentName), whose fresh computer is provisioned as the service account on every run. Unless overridden, a service-account automation defaults to privacyLevel "organization" and sessionPrivacy "team", because there is no human owner to surface it; tell the user this before confirming.'
      ),
    runAsServiceAccountName: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        "Same as runAsServiceAccountId, but by the service account's name as the user says it (see ListServiceAccounts); resolved to its id at creation time. Provide one of runAsServiceAccountId or runAsServiceAccountName, not both."
      ),
    privacyLevel: AutomationPrivacyLevelSchema.optional().describe(
      'Who can see and manage the automation: "private" (only the creator) or "organization" (every member). Defaults to "private", or to "organization" when runAsServiceAccountId is set. Remote automations only.'
    ),
    sessionPrivacy: AutomationSessionPrivacySchema.optional().describe(
      'Who can open the sessions each run spawns: "private" (only the creator) or "team" (every member). Defaults to "private", or to "team" when runAsServiceAccountId is set or privacyLevel is "organization". Remote automations only.'
    ),
    deliverToSessionId: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(DELIVER_TO_SESSION_DESCRIPTION),
    workstreamId: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .optional()
      .describe(
        'Optional Software Factory workstream id. Set this when the automation is created as part of a workstream so it stays linked to that workstream.'
      ),
    tags: z
      .array(z.string().trim().min(1).max(128))
      .max(16)
      .optional()
      .describe(
        'Optional tags stored on the remote automation, used for grouping and lifecycle linkage (e.g. "sf-workstream:<id>" ties the automation to a Software Factory workstream so workstream deletion removes it). Remote automations only.'
      ),
  })
  .superRefine((raw, ctx) => {
    const data = validateSandboxEnvironmentTargetAliases(raw, ctx);
    if (data === undefined) return;
    const isSlack = data.trigger === 'slack';
    // A channel choice creates nothing, so none of the create requirements
    // (name, prompt, channels, run target) apply to it; the flag itself stays
    // Slack-only and remote-only like the Slack create it stands in for. A
    // call that also describes an automation is refused rather than answered
    // with the channels alone, so the caller never takes the choice for a
    // create.
    if (data.chooseSlackChannels) {
      if (!isSlack) {
        requireField(
          ctx,
          'chooseSlackChannels',
          'chooseSlackChannels is only supported when trigger is "slack".'
        );
      }
      if (data.executionLocation === 'local') {
        requireField(
          ctx,
          'chooseSlackChannels',
          'chooseSlackChannels is only supported when executionLocation is "remote".'
        );
      }
      const described = Object.entries(data)
        .filter(
          ([field, value]) =>
            !CHOOSE_SLACK_CHANNELS_CREATE_FIELDS.has(field) &&
            value !== undefined
        )
        .map(([field]) => field);
      if (described.length > 0) {
        requireField(
          ctx,
          'chooseSlackChannels',
          `chooseSlackChannels only chooses channels and cannot be combined with ${described.join(', ')}. To have the user choose the channels, call again with only trigger, executionLocation, chooseSlackChannels, and an optional nameFilter; to create the automation, call again without chooseSlackChannels.`
        );
      }
      return;
    }
    if (data.nameFilter !== undefined) {
      requireField(
        ctx,
        'nameFilter',
        'nameFilter only applies with chooseSlackChannels: true.'
      );
    }
    // A shared-session automation runs wherever its session lives, so it
    // cannot also name a run target, and Slack runs provision their own.
    if (data.deliverToSessionId !== undefined) {
      for (const field of DELIVER_TO_SESSION_CONFLICTING_FIELDS) {
        if (data[field] !== undefined) {
          requireField(
            ctx,
            field,
            `${field} cannot be combined with deliverToSessionId; the run happens wherever that session lives.`
          );
        }
      }
      if (isSlack) {
        requireField(
          ctx,
          'deliverToSessionId',
          'Slack automations cannot deliver into an existing session.'
        );
      }
    }
    // The preset supplies both; anything else needs them spelled out.
    const hasPresetDefaults = data.templateId === 'incident-response';
    if (data.name === undefined && !hasPresetDefaults) {
      requireField(
        ctx,
        'name',
        'name is required unless templateId supplies a preset name.'
      );
    }
    if (data.prompt === undefined && !hasPresetDefaults) {
      requireField(
        ctx,
        'prompt',
        'prompt is required unless templateId supplies a preset prompt.'
      );
    }
    const remoteTargets = [
      data.computerId,
      data.computerName,
      data.environmentId,
      data.environmentName,
    ].filter((target) => target !== undefined);
    // Every remote trigger must name a run target, Slack included: its runs
    // are dispatched by the backend per matching message and a user-owned
    // Slack automation has no default target, so one saved without a target
    // never runs (the backend rejects the create). A shared-session
    // automation runs where its target session lives instead.
    if (
      data.executionLocation === 'remote' &&
      remoteTargets.length === 0 &&
      data.deliverToSessionId === undefined
    ) {
      requireField(
        ctx,
        'computerId',
        'computerId, computerName, environmentId, or environmentName is required when executionLocation is "remote".'
      );
    }
    if (remoteTargets.length > 1) {
      requireField(
        ctx,
        data.environmentId
          ? 'environmentId'
          : data.environmentName
            ? 'environmentName'
            : 'computerName',
        'Provide exactly one of computerId, computerName, environmentId, or environmentName.'
      );
    }
    if (data.executionLocation === 'local' && data.computerId) {
      requireField(
        ctx,
        'computerId',
        'computerId is only supported when executionLocation is "remote".'
      );
    }
    if (data.executionLocation === 'local' && data.computerName) {
      requireField(
        ctx,
        'computerName',
        'computerName is only supported when executionLocation is "remote".'
      );
    }
    if (data.executionLocation === 'local' && data.environmentId) {
      requireField(
        ctx,
        'environmentId',
        'environmentId is only supported when executionLocation is "remote".'
      );
    }
    if (data.executionLocation === 'local' && data.environmentName) {
      requireField(
        ctx,
        'environmentName',
        'environmentName is only supported when executionLocation is "remote".'
      );
    }
    if (data.executionLocation === 'local' && data.tags) {
      requireField(
        ctx,
        'tags',
        'tags are only supported when executionLocation is "remote".'
      );
    }
    // Every remote type can be chained after other automations; the local
    // daemon store has no field for sources and no run-end hook to act on them.
    if (
      data.executionLocation === 'local' &&
      data.triggeredByAutomationIds !== undefined
    ) {
      requireField(
        ctx,
        'triggeredByAutomationIds',
        'triggeredByAutomationIds is only supported when executionLocation is "remote".'
      );
    }
    if (
      data.executionLocation === 'local' &&
      data.passUpstreamContext !== undefined
    ) {
      requireField(
        ctx,
        'passUpstreamContext',
        'passUpstreamContext is only supported when executionLocation is "remote".'
      );
    }
    if (data.executionLocation === 'local' && data.privacyLevel) {
      requireField(
        ctx,
        'privacyLevel',
        'privacyLevel is only supported when executionLocation is "remote".'
      );
    }
    if (data.executionLocation === 'local' && data.sessionPrivacy) {
      requireField(
        ctx,
        'sessionPrivacy',
        'sessionPrivacy is only supported when executionLocation is "remote".'
      );
    }
    if (data.runAsServiceAccountId && data.runAsServiceAccountName) {
      requireField(
        ctx,
        'runAsServiceAccountName',
        'Provide either runAsServiceAccountId or runAsServiceAccountName, not both.'
      );
    }
    const runAsField = data.runAsServiceAccountId
      ? 'runAsServiceAccountId'
      : data.runAsServiceAccountName
        ? 'runAsServiceAccountName'
        : undefined;
    // A service-account run executes as its target computer's owner, or as
    // the account a Environment-backed run provisions its fresh computer for;
    // the local daemon always runs as the current user. Every remote trigger
    // honors the account, as on the web, and the general rule above already
    // rejected a targetless remote create before this point.
    if (runAsField && data.executionLocation === 'local') {
      requireField(
        ctx,
        runAsField,
        `${runAsField} is only supported when executionLocation is "remote".`
      );
    }
    if (!isSlack) {
      for (const field of SLACK_ONLY_CREATE_FIELDS) {
        if (data[field] !== undefined) {
          requireField(
            ctx,
            field,
            `${field} is only supported when trigger is "slack".`
          );
        }
      }
    }
    if (data.trigger !== 'webhook') {
      for (const field of WEBHOOK_ONLY_CREATE_FIELDS) {
        if (data[field] !== undefined) {
          requireField(
            ctx,
            field,
            `${field} is only supported when trigger is "webhook".`
          );
        }
      }
    }
    if (isSlack) {
      // Slack events are routed by the backend to a cloud target; the local
      // daemon never sees them.
      if (data.executionLocation === 'local') {
        requireField(
          ctx,
          'executionLocation',
          'Slack automations are remote-only: set executionLocation to "remote".'
        );
      }
      if (!data.slackChannels?.length && !data.slackChannelPatterns?.length) {
        requireField(
          ctx,
          'slackChannels',
          'At least one of slackChannels or slackChannelPatterns is required when trigger is "slack".'
        );
      }
      if (data.schedule !== undefined) {
        requireField(
          ctx,
          'schedule',
          'schedule is only supported when trigger is "schedule".'
        );
      }
      // Slack runs read `triggerConfig.customPrompt` verbatim, so the folded
      // prompt sections would be accepted and then ignored.
      for (const field of [
        'visualization_instruction',
        'memory_instruction',
      ] as const) {
        if (data[field] !== undefined) {
          requireField(
            ctx,
            field,
            `${field} is only supported when trigger is "schedule" or "webhook".`
          );
        }
      }
      return;
    }
    if (data.trigger === 'webhook') {
      // Webhook runs are dispatched by the backend against a cloud target;
      // the local daemon has no receiver and never sees these automations.
      if (data.executionLocation === 'local') {
        requireField(
          ctx,
          'executionLocation',
          'Webhook automations are remote-only: set executionLocation to "remote".'
        );
      }
      if (data.schedule !== undefined) {
        requireField(
          ctx,
          'schedule',
          'schedule is only supported when trigger is "schedule".'
        );
      }
      if (
        data.payloadRegex !== undefined &&
        !isCompilableRegex(data.payloadRegex)
      ) {
        requireField(
          ctx,
          'payloadRegex',
          'payloadRegex must be a valid JavaScript regular expression.'
        );
      }
      return;
    }
    if (data.trigger === 'automation') {
      // A chained automation is started by the backend when a run of one of
      // its sources ends; the local daemon has no such hook.
      if (data.executionLocation === 'local') {
        requireField(
          ctx,
          'executionLocation',
          'Automation-triggered automations are remote-only: set executionLocation to "remote".'
        );
      }
      if (data.schedule !== undefined) {
        requireField(
          ctx,
          'schedule',
          'schedule is only supported when trigger is "schedule".'
        );
      }
      return;
    }
    if (data.schedule === undefined) {
      requireField(
        ctx,
        'schedule',
        'schedule is required when trigger is "schedule".'
      );
    }
  });

// ListAutomations
export const AutomationListToolInputSchema = z.object({
  executionLocation: ExecutionLocationSchema.default('local').describe(
    'Where to list automations from: "local" for this machine or "remote" for cloud automations.'
  ),
});

// ListAutomationTemplates
// Template discovery describes triggers independently of what the create
// tool accepts as input, so the filter is its own enum rather than
// `AutomationTriggerSchema`.
const AutomationTemplateTriggerSchema = z.enum([
  'schedule',
  'webhook',
  'slack',
]);
export type AutomationTemplateTrigger = z.infer<
  typeof AutomationTemplateTriggerSchema
>;
export const AutomationTemplatesListToolInputSchema = z.object({
  trigger: AutomationTemplateTriggerSchema.optional().describe(
    'Only list templates for this trigger type. Omit to list every template.'
  ),
});

// ReadAutomation
export const AutomationReadToolInputSchema = z.object({
  executionLocation: ExecutionLocationSchema.default('local').describe(
    'Where to read the automation from: "local" for this machine or "remote" for cloud automations.'
  ),
  automationId: AutomationIdSchema.describe('Automation id.'),
});

// DeleteAutomation
export const AutomationDeleteToolInputSchema = z.object({
  executionLocation: ExecutionLocationSchema.default('local').describe(
    'Where to delete the automation from: "local" for this machine or "remote" for cloud automations.'
  ),
  automationId: AutomationIdSchema.describe('Automation id.'),
});

// RunAutomation
// The target is named by exactly one of id or name; the name is resolved
// against the caller's cloud automations at call time, the same list
// ListAutomations shows. The exactly-one rule lives in a refinement, which
// the tool-call JSON schema cannot carry, so the CLI service enforces it
// again by running this schema.
export const AutomationRunToolInputSchema = z
  .object({
    automationId: AutomationIdSchema.optional().describe(
      'Id of the cloud automation to start (see ListAutomations with executionLocation="remote"). Provide exactly one of automationId or automationName.'
    ),
    automationName: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        'Name of the cloud automation to start, matched exactly (case-insensitive) against the automations ListAutomations with executionLocation="remote" shows and resolved to its id at call time. If the name matches multiple automations, ask the user which one to use and retry with its automationId. Provide exactly one of automationId or automationName.'
      ),
  })
  .superRefine((data, ctx) => {
    if (data.automationId === undefined && data.automationName === undefined) {
      requireField(
        ctx,
        'automationId',
        'automationId or automationName is required.'
      );
    }
    if (data.automationId !== undefined && data.automationName !== undefined) {
      requireField(
        ctx,
        'automationName',
        'Provide exactly one of automationId or automationName.'
      );
    }
  });

// EditAutomation
/**
 * The edit fields that only mean something on a Slack automation. Owned here
 * so the tool-input schema, its refinements, and the CLI service that decides
 * whether an edit touches the Slack trigger config all read one field set.
 * Slack list edits are add/remove pairs rather than whole-list replacement,
 * so a caller never has to read the current list back to keep the rest.
 */
export const SlackAutomationEditFieldsSchema = z.object({
  addSlackChannels: z
    .array(SlackListEntrySchema)
    .max(50)
    .optional()
    .describe(
      'Slack channels (name or id) to start triggering on; names are resolved against the channels the Factory Slack app can see, ids come straight from chooseSlackChannels. Existing channels are kept. Remote Slack automations only.'
    ),
  removeSlackChannels: z
    .array(SlackListEntrySchema)
    .max(50)
    .optional()
    .describe(
      'Slack channels (name or id) to stop triggering on; each must currently be configured. Remote Slack automations only.'
    ),
  addSlackChannelPatterns: z
    .array(SlackListEntrySchema)
    .max(SLACK_CHANNEL_PATTERN_MAX_COUNT)
    .optional()
    .describe(
      'Wildcard channel-name rules such as "incident-*" to add. Remote Slack automations only.'
    ),
  removeSlackChannelPatterns: z
    .array(SlackListEntrySchema)
    .max(SLACK_CHANNEL_PATTERN_MAX_COUNT)
    .optional()
    .describe(
      'Wildcard channel-name rules to drop, as currently configured. Remote Slack automations only.'
    ),
  addKeywords: z
    .array(SlackListEntrySchema)
    .max(50)
    .optional()
    .describe(
      'Phrases to add to the keyword filter; once any keyword is set, only messages containing one of them trigger a run. Remote Slack automations only.'
    ),
  removeKeywords: z
    .array(SlackListEntrySchema)
    .max(50)
    .optional()
    .describe(
      'Phrases to drop from the keyword filter; dropping the last one makes every message eligible. Remote Slack automations only.'
    ),
  addExcludedKeywords: z
    .array(SlackListEntrySchema)
    .max(50)
    .optional()
    .describe(
      'Phrases to add to the exclusion filter; messages containing any of them never trigger a run. Remote Slack automations only.'
    ),
  removeExcludedKeywords: z
    .array(SlackListEntrySchema)
    .max(50)
    .optional()
    .describe(
      'Phrases to drop from the exclusion filter. Remote Slack automations only.'
    ),
  addExcludedAuthors: z
    .array(SlackListEntrySchema)
    .max(50)
    .optional()
    .describe(
      'Senders to stop triggering on: a Slack member id, a bot id, or a bot display name. Remote Slack automations only.'
    ),
  removeExcludedAuthors: z
    .array(SlackListEntrySchema)
    .max(50)
    .optional()
    .describe(
      'Senders to drop from the exclusion list. Remote Slack automations only.'
    ),
  messageSource: SlackMessageSourceSchema.optional().describe(
    'New sender filter: "anyone", "humans", or "bots". Remote Slack automations only.'
  ),
});
export type SlackAutomationEditFields = z.infer<
  typeof SlackAutomationEditFieldsSchema
>;
export type SlackAutomationEditField = keyof SlackAutomationEditFields;
/** Every key of `SlackAutomationEditFieldsSchema`, for presence checks. */
export const SLACK_AUTOMATION_EDIT_FIELDS =
  SlackAutomationEditFieldsSchema.keyof().options;

/**
 * The Slack-only edit fields the caller actually asked for. An empty
 * add/remove list asks for nothing, like a declined rotation, so presence is
 * judged by content. Shared by the input refinement and the CLI service so
 * "what counts as a Slack edit" has one owner.
 */
export function requestedSlackEditFields(
  input: SlackAutomationEditFields
): SlackAutomationEditField[] {
  return SLACK_AUTOMATION_EDIT_FIELDS.filter((field) => {
    const value = input[field];
    return Array.isArray(value) ? value.length > 0 : value !== undefined;
  });
}
const SLACK_EDIT_LIST_PAIRS = [
  ['addSlackChannels', 'removeSlackChannels'],
  ['addSlackChannelPatterns', 'removeSlackChannelPatterns'],
  ['addKeywords', 'removeKeywords'],
  ['addExcludedKeywords', 'removeExcludedKeywords'],
  ['addExcludedAuthors', 'removeExcludedAuthors'],
] as const satisfies readonly (readonly [
  SlackAutomationEditField,
  SlackAutomationEditField,
])[];

export const AutomationEditToolInputSchema = z
  .object({
    executionLocation: ExecutionLocationSchema.default('local').describe(
      'Where to edit the automation: "local" for this machine or "remote" for cloud automations.'
    ),
    automationId: AutomationIdSchema.describe('Automation id.'),
    name: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .optional()
      .describe('New display name.'),
    description: z
      .string()
      .trim()
      .max(1024)
      .optional()
      .describe('New description.'),
    schedule: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        'New cron expression or natural-language cadence. Schedule-triggered automations only.'
      ),
    payloadRegex: PayloadRegexSchema.optional().describe(
      'New payload filter for a webhook automation: a JavaScript regular expression tested against the raw delivery body. Pass an empty string to clear the filter and run on every delivery. Remote webhook automations only.'
    ),
    maxRunsPerHour: WebhookMaxRunsPerHourSchema.optional().describe(
      `New limit on how many runs webhook deliveries may start per clock hour, from 1 to ${WEBHOOK_MAX_RUNS_PER_HOUR_CEILING}; deliveries past it are recorded as capped and do not start a run. Remote webhook automations only.`
    ),
    rotateWebhookSecret: z
      .boolean()
      .optional()
      .describe(
        "Set to true to invalidate a webhook automation's current secret and mint a replacement, returned exactly once. Deliveries signed with the old secret start failing immediately. Remote webhook automations only."
      ),
    prompt: PromptSchema.optional().describe('New agent instructions.'),
    model: z
      .string()
      .trim()
      .optional()
      .describe(
        'New model for run sessions. Accepts a model id, a model display name, or "cheapest" to pin the lowest-cost available model. Pass an empty string to clear the pin and use the default model.'
      ),
    reasoningEffort: z
      .string()
      .trim()
      .optional()
      .describe(
        'New reasoning effort for run sessions (e.g. "low", "medium", "high"). Pass an empty string to clear it. Remote automations only.'
      ),
    status: AutomationStatusSchema.optional().describe(
      'New status: "active" or "paused".'
    ),
    computerId: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        'Move a remote automation to a different computer. For a Slack automation that runs as a service account, the computer must be one that service account owns.'
      ),
    triggeredByAutomationIds:
      TriggeredByAutomationIdsSchema.optional().describe(
        `Replace the full list of cloud automations whose runs start this one (up to ${MAX_NEXT_AUTOMATION_IDS}); pass an empty array so nothing starts it. Read the automation first to keep entries the user did not ask to drop. Any remote non-CI automation accepts it. A new source cannot make a chain over ${MAX_CHAIN_DEPTH} automations deep.`
      ),
    passUpstreamContext: z
      .boolean()
      .optional()
      .describe(
        "Turn the upstream-context switch on (true) or off (false): whether a run started by one of this automation's sources receives that source run's outcome and final message in its prompt. Omit to leave it unchanged. Remote only."
      ),
    ...SlackAutomationEditFieldsSchema.shape,
    deliverToSessionId: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        'Move a shared-session automation to another existing session; "current" names the session you are in. Only for automations created with deliverToSessionId, and the new session must be on the same kind of machine (a Factory computer, including BYOM computers, or this local machine). It cannot be cleared, and cannot be combined with computerId.'
      ),
    chooseSlackChannels: z
      .boolean()
      .optional()
      .describe(
        'Set to true to have the user change the channels of this remote Slack automation; edits nothing. May be combined only with automationId, executionLocation "remote", and nameFilter. Returns the user\'s picker selection and the channels it adds and removes in the interactive terminal, otherwise the channels the Factory Slack app can see with the ones this automation already triggers on marked.'
      ),
    nameFilter: SlackChannelNameFilterSchema,
  })
  .superRefine((data, ctx) => {
    const slackEditFields = requestedSlackEditFields(data);
    const firstSlackEditField = slackEditFields[0];
    const hasSlackEdit = slackEditFields.length > 0;
    const webhookEditField = requestedWebhookEditField(data);
    const hasAnyUpdate =
      data.name !== undefined ||
      data.description !== undefined ||
      data.schedule !== undefined ||
      webhookEditField !== undefined ||
      data.prompt !== undefined ||
      data.model !== undefined ||
      data.reasoningEffort !== undefined ||
      data.status !== undefined ||
      data.computerId !== undefined ||
      // `[]` is an update: it clears the sources.
      data.triggeredByAutomationIds !== undefined ||
      data.passUpstreamContext !== undefined ||
      data.deliverToSessionId !== undefined ||
      hasSlackEdit;
    // A channel choice edits nothing, so it is the one call that needs no
    // update field, and it cannot ride along with one: the caller would get
    // the channels and no edit. Slack automations only exist remotely.
    if (data.chooseSlackChannels) {
      if (hasAnyUpdate) {
        requireField(
          ctx,
          'chooseSlackChannels',
          'chooseSlackChannels only chooses channels and cannot be combined with an update. To have the user choose the channels, call again with only automationId, executionLocation, chooseSlackChannels, and an optional nameFilter; to edit the automation, call again without chooseSlackChannels.'
        );
      }
      if (data.executionLocation === 'local') {
        requireField(
          ctx,
          'chooseSlackChannels',
          'chooseSlackChannels is only supported when executionLocation is "remote".'
        );
      }
      return;
    }
    if (data.nameFilter !== undefined) {
      requireField(
        ctx,
        'nameFilter',
        'nameFilter only applies with chooseSlackChannels: true.'
      );
    }
    if (!hasAnyUpdate) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Provide at least one field to update.',
      });
    }
    // A shared-session automation's computer follows its session.
    if (
      data.deliverToSessionId !== undefined &&
      data.computerId !== undefined
    ) {
      requireField(
        ctx,
        'computerId',
        'computerId cannot be combined with deliverToSessionId; the run happens wherever that session lives.'
      );
    }
    // Adding and removing the same entry in one call has no meaning; the
    // net result would depend on the order the service applies them in.
    for (const [addField, removeField] of SLACK_EDIT_LIST_PAIRS) {
      const isChannel = addField === 'addSlackChannels';
      const removals = new Set(
        (data[removeField] ?? []).map((entry) =>
          normalizeSlackListEntry(entry, isChannel)
        )
      );
      const conflict = (data[addField] ?? []).find((entry) =>
        removals.has(normalizeSlackListEntry(entry, isChannel))
      );
      if (conflict !== undefined) {
        requireField(
          ctx,
          removeField,
          `"${conflict}" is in both ${addField} and ${removeField}; list it in one or the other.`
        );
      }
    }
    if (
      data.payloadRegex !== undefined &&
      data.payloadRegex !== '' &&
      !isCompilableRegex(data.payloadRegex)
    ) {
      requireField(
        ctx,
        'payloadRegex',
        'payloadRegex must be a valid JavaScript regular expression.'
      );
    }
    // The backend rejects a self-edge too, but only after a round trip; the
    // model gets the same answer here without spending the call.
    if (data.triggeredByAutomationIds?.includes(data.automationId)) {
      requireField(
        ctx,
        'triggeredByAutomationIds',
        'triggeredByAutomationIds cannot include the automation being edited.'
      );
    }
    // An automation has one trigger, so these field sets are mutually
    // exclusive: the target automation would ignore whichever one does not
    // belong to it. The service checks each field against the automation's
    // actual trigger type; this only catches the self-contradicting request.
    if (data.schedule !== undefined && webhookEditField !== undefined) {
      requireField(
        ctx,
        'schedule',
        'schedule applies to schedule-triggered automations, and payloadRegex/maxRunsPerHour/rotateWebhookSecret to webhook automations; edit one trigger type at a time.'
      );
    }
    if (firstSlackEditField !== undefined) {
      const otherTriggerField =
        data.schedule !== undefined ? 'schedule' : webhookEditField;
      if (otherTriggerField) {
        requireField(
          ctx,
          otherTriggerField,
          `Slack fields (${slackEditFields.join(', ')}) apply to Slack automations, and ${otherTriggerField} to ${otherTriggerField === 'schedule' ? 'schedule-triggered' : 'webhook'} automations; edit one trigger type at a time.`
        );
      }
      // Slack automations only exist remotely; the local daemon store would
      // ignore every one of these and report success.
      if (data.executionLocation === 'local') {
        requireField(
          ctx,
          firstSlackEditField,
          `${slackEditFields.join(', ')} ${slackEditFields.length > 1 ? 'are' : 'is'} only supported when executionLocation is "remote".`
        );
      }
    }
    if (data.executionLocation === 'local') {
      if (data.description !== undefined) {
        requireField(
          ctx,
          'description',
          'description is only supported when executionLocation is "remote".'
        );
      }
      // Webhook automations only exist remotely, so their edit knobs are
      // meaningless against the local daemon store.
      for (const field of WEBHOOK_EDIT_FIELDS) {
        if (data[field] !== undefined) {
          requireField(
            ctx,
            field,
            `${field} is only supported when executionLocation is "remote".`
          );
        }
      }
      // Local model and schedule edits ride the daemon's per-field
      // UPDATE_AUTOMATION_MODEL and UPDATE_AUTOMATION_SCHEDULE RPCs; reasoning
      // effort has no per-field RPC, so it stays remote-only.
      if (data.reasoningEffort !== undefined) {
        requireField(
          ctx,
          'reasoningEffort',
          'reasoningEffort edits are only supported when executionLocation is "remote".'
        );
      }
      if (data.computerId !== undefined) {
        requireField(
          ctx,
          'computerId',
          'computerId is only supported when executionLocation is "remote".'
        );
      }
      if (data.triggeredByAutomationIds !== undefined) {
        requireField(
          ctx,
          'triggeredByAutomationIds',
          'triggeredByAutomationIds is only supported when executionLocation is "remote".'
        );
      }
      if (data.passUpstreamContext !== undefined) {
        requireField(
          ctx,
          'passUpstreamContext',
          'passUpstreamContext is only supported when executionLocation is "remote".'
        );
      }
      // A local automation's target lives in its HEARTBEAT.md, which the
      // daemon edit RPCs do not rewrite.
      if (data.deliverToSessionId !== undefined) {
        requireField(
          ctx,
          'deliverToSessionId',
          'deliverToSessionId edits are only supported when executionLocation is "remote".'
        );
      }
    }
  });
