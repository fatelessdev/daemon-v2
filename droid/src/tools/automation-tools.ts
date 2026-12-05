import {
  Automation,
  AutomationTriggerType,
  SlackAutomationSessionPrivacy,
} from '@factory/common/api/v0/automations';
import {
  AUTOMATION_WEBHOOK_DEFAULT_MAX_RUNS_PER_HOUR,
  AutomationCreationSource,
  AutomationPrivacyLevel,
} from '@factory/common/automations';
import { SlackTriggerEvent } from '@factory/common/integrations';
import { ToolExecutionErrorType } from '@factory/common/session';
import {
  AUTOMATION_MANAGEMENT_CLI_TOOLS,
  listAutomationTemplatesCliTool,
  readAutomationCliTool,
} from '@factory/droid-core/tools/definitions';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import { modelResultBudget } from '@factory/droid-core/tools/utils/large-output';
import { logWarn, Metrics } from '@factory/logging';
import {
  isFetchError,
  MetaError,
  ToolAbortError,
} from '@factory/logging/errors';
import {
  getAutomationRunTargetLabel,
  isLocalAutomation,
  resolveAutomationRunFailureCopy,
  resolveAutomationRunTarget,
} from '@factory/utils/automations';
import { assertNever } from '@factory/utils/errors';
import { resolveSlackTriggerEvents } from '@factory/utils/integrations';

import { getI18n } from '@/i18n';
import {
  getKnownPinnableModelIds,
  resolveAutomationModelInput,
} from '@/models/modelResolution';
import { requestPickerSelection } from '@/services/AskUserAnswerStore';
import {
  createAutomation,
  deleteAutomation,
  editAutomation,
  findChainSources,
  listAutomations,
  listSlackChannelsForCreate,
  listSlackChannelsForEdit,
  readAutomation,
  assertSessionTargetCompatible,
  readRecentAutomationRuns,
  readWebhookDeliveries,
  resolveDeliveryTarget,
  resolveSessionReference,
  runAutomation,
} from '@/services/automations/automationService';
import {
  AUTOMATION_TEMPLATE_PRESETS,
  MACHINE_INTERRUPTION_REMINDER,
  OWN_MACHINE_NOTE,
  SHARED_SESSION_MODEL_IGNORED_NOTE,
} from '@/services/automations/constants';
import { describeSlackChannel } from '@/services/automations/slackTriggerConfig';
import type {
  AutomationTemplatePreset,
  RecentAutomationRun,
  RecentAutomationRuns,
  SlackChannelChoices,
} from '@/services/automations/types';
import { emitNotificationHook } from '@/services/hook-utils';
import { withMissionAwaitingUserInput } from '@/services/mission/missionRunnerOperations';
import { getToolAutomationRunContext } from '@/tools/executors/client/utils/protectedWritePath';
import { getTUIToolRegistry } from '@/tools/registry';
import type {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';
import { sanitizeInlineText } from '@/utils/sanitizeInlineText';
import { canSessionAskUser } from '@/utils/toolAvailability';

import type {
  AutomationTriggerConfig,
  AutomationWebhookCredentials,
  AutomationWebhookDelivery,
} from '@factory/common/api/v0/automations';
import type { AutomationRunFailureReason } from '@factory/common/automations';
import type {
  AutomationCreateParams,
  AutomationDeleteParams,
  AutomationEditParams,
  AutomationListParams,
  AutomationReadParams,
  AutomationRunParams,
  AutomationTemplatesListParams,
} from '@factory/droid-core/tools/definitions/cli';
import type {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';
import type { AutomationEntry } from '@factory/droid-sdk-core/protocol/daemon';
import type {
  PickOptionsRequestParams,
  PickOptionsResult,
} from '@factory/droid-sdk-core/protocol/droid';

const AUTOMATION_TOOL_METRIC = 'automation_tool_invocation_count';

// `partial` covers a call that did what it could: the edit landed but the
// rotation behind it failed (or, for the memory tools, an outcome change
// that landed locally but not on the backend). Counting that as a plain
// success would hide those failures from the metric entirely, since they no
// longer throw. `choose_slack_channels` is the channel choice
// CreateAutomation and EditAutomation answer when called with
// `chooseSlackChannels: true`; it is counted apart from the mutation each
// tool is named for. The memory tools (`memory_read`, `memory_edit`,
// `run_outcome`) add `conflict`, an edit the engine refused with the current
// text (the caller is expected to redo it), and `refused`, a call the target
// cannot serve (remote host, no memory directory, shared session, protected
// path).
type AutomationToolName =
  | 'create'
  | 'list'
  | 'read'
  | 'edit'
  | 'delete'
  | 'choose_slack_channels'
  | 'files_read'
  | 'files_edit'
  | 'run_outcome';

type AutomationToolOutcome =
  | 'success'
  | 'partial'
  | 'failure'
  | 'conflict'
  | 'refused';

// How a channel choice was answered: the user's picker selection, the list
// (nobody at the terminal, or a call from inside Script), or the list after
// the picker round trip failed.
type SlackChannelChoiceMode = 'picker' | 'list' | 'picker_fallback';

/**
 * `location` is where the automation's files live; the file tools learn
 * it from the resolved target, so a call refused before one is resolved
 * carries none.
 */
export function logAutomationTool(
  tool: AutomationToolName,
  outcome: AutomationToolOutcome,
  location?: 'local' | 'remote',
  mode?: SlackChannelChoiceMode
): void {
  Metrics.addToCounter(AUTOMATION_TOOL_METRIC, 1, {
    toolName: tool,
    status: outcome,
    ...(location ? { location } : {}),
    ...(mode ? { mode } : {}),
  });
}

type RunAutomationReason =
  | 'local_only'
  | 'not_found'
  | 'ambiguous_name'
  | 'computer_offline'
  | 'daemon_incompatible'
  | 'not_runnable'
  | 'self_start'
  | 'api_disabled'
  | 'invalid_input'
  | 'network'
  | 'backend_error'
  | 'dispatch_failed';

// RunAutomation is audited on the same counter but with its own vocabulary:
// every call lands exactly once as started, refused, or failed, and the two
// non-start outcomes carry a fixed reason code. A refused or failed kick is
// not a run of the target automation, so none of this touches the
// automation-run metrics; this counter is the only record of the attempt.
function logRunAutomationTool(
  outcome: 'started' | 'refused' | 'failed',
  reason?: RunAutomationReason
): void {
  Metrics.addToCounter(AUTOMATION_TOOL_METRIC, 1, {
    toolName: 'run',
    status: outcome,
    location: 'remote',
    ...(reason ? { reason } : {}),
  });
}

interface RunAutomationFailure {
  outcome: 'refused' | 'failed';
  reason: RunAutomationReason;
  /** User-facing explanation; the backend's `detail` when it answered. */
  detail: string;
}

// Every refusal steers the caller away from an immediate retry, which would
// be refused the same way. An ambiguous name is the one refusal a retry can
// fix, once the caller has asked the user which automation they meant.
function describeRefusalNextStep(reason: RunAutomationReason): string {
  return reason === 'ambiguous_name'
    ? 'Ask the user which one to use, then retry with its automationId.'
    : 'Do not retry immediately.';
}

/** The target as the caller named it, for messages about it. */
function describeRunTarget(target: AutomationRunParams): string {
  return target.automationId !== undefined
    ? target.automationId
    : `named "${target.automationName}"`;
}

// A 424 covers three things on the target's self-hosted machine: it is
// unreachable, its droid predates the dispatch RPC, or it tried and could not
// start the session. The backend's fixed wording is the only thing that tells
// them apart, so it is matched here to keep the counts separate.
const COMPUTER_OFFLINE_DETAIL_MARKER = ' is offline or hibernating;';
const DAEMON_INCOMPATIBLE_DETAIL_PREFIX = 'Update droid on ';

/**
 * Sort a run failure into the tool's outcome vocabulary. Refusals are the
 * answers a caller can act on (wrong target, host offline);
 * everything else is a failure to get an answer at all. The reason is derived
 * from the HTTP status or the service's tagged `reason`, never from free text,
 * because it becomes a metric label.
 */
function classifyRunAutomationError(
  target: AutomationRunParams,
  error: unknown
): RunAutomationFailure {
  const notFoundDetail = `Automation ${describeRunTarget(target)} not found, or not owned by the current identity`;
  if (isFetchError(error)) {
    const status = error.response.status;
    const detail = error.metadata?.errorMessage || error.message;
    switch (status) {
      // The run endpoint's refusal of a target it will not start on demand
      // (400) or as it stands now (409); its detail says why.
      case 400:
      case 409:
        return { outcome: 'refused', reason: 'not_runnable', detail };
      case 403:
        return { outcome: 'refused', reason: 'api_disabled', detail };
      case 404:
        return {
          outcome: 'refused',
          reason: 'not_found',
          detail: notFoundDetail,
        };
      case 424:
        if (detail.includes(COMPUTER_OFFLINE_DETAIL_MARKER)) {
          return { outcome: 'refused', reason: 'computer_offline', detail };
        }
        if (detail.startsWith(DAEMON_INCOMPATIBLE_DETAIL_PREFIX)) {
          return { outcome: 'refused', reason: 'daemon_incompatible', detail };
        }
        // The host was reached and could not start the run.
        return { outcome: 'failed', reason: 'backend_error', detail };
      default:
        return { outcome: 'failed', reason: 'backend_error', detail };
    }
  }
  const message = error instanceof Error ? error.message : String(error);
  if (error instanceof MetaError) {
    switch (error.metadata?.reason) {
      // The service's own not-found already names the target the way the
      // caller gave it (and, for a name, lists what does exist).
      case 'remote_automation_not_found':
        return { outcome: 'refused', reason: 'not_found', detail: message };
      case 'remote_automation_name_ambiguous':
        return {
          outcome: 'refused',
          reason: 'ambiguous_name',
          detail: message,
        };
      case 'remote_automation_run_invalid_input':
        return { outcome: 'failed', reason: 'invalid_input', detail: message };
      case 'remote_automation_local_only':
        return { outcome: 'refused', reason: 'local_only', detail: message };
      case 'remote_automation_self_start':
        return { outcome: 'refused', reason: 'self_start', detail: message };
      // Answers from this machine's own daemon, which hosts the target.
      case 'local_automation_not_runnable':
        return { outcome: 'refused', reason: 'not_runnable', detail: message };
      case 'local_automation_dispatch_failed':
        return {
          outcome: 'failed',
          reason: 'dispatch_failed',
          detail: message,
        };
      default:
        // A response the client could not parse, or a client-side failure
        // before the request (e.g. no credentials).
        return { outcome: 'failed', reason: 'backend_error', detail: message };
    }
  }
  return { outcome: 'failed', reason: 'network', detail: message };
}

interface ModelSegmentContext {
  location: 'local' | 'remote';
  /** Catalog ids for availability annotation; undefined skips annotation. */
  knownModelIds?: ReadonlySet<string> | undefined;
}

// Model/effort pins surface in the formatted rows so an agent that just set
// them (e.g. the SF workstream creation skill) can verify the pin landed via
// ReadAutomation; absent segments mean the default model / default effort.
// Pins the catalog cannot resolve are annotated so "verify the pin" catches
// invented ids instead of echoing them back as if they were valid. Remote
// BYOK pins are exempt: `custom:*` ids resolve on the target machine, whose
// settings no local catalog can see.
function formatModelSegments(
  config: {
    model?: string | null;
    reasoningEffort?: string | null;
  },
  context: ModelSegmentContext
): string {
  let model = '';
  if (config.model) {
    const verifiable = !(
      context.location === 'remote' && config.model.startsWith('custom:')
    );
    const unresolved =
      verifiable &&
      context.knownModelIds !== undefined &&
      !context.knownModelIds.has(config.model);
    const annotation = unresolved
      ? ' (unresolved: runs fall back to the default model)'
      : '';
    model = ` · model:${config.model}${annotation}`;
  }
  const effort = config.reasoningEffort
    ? ` · effort:${config.reasoningEffort}`
    : '';
  return `${model}${effort}`;
}

// Slack automations store no cron either; the slot carries the channel set and
// the filters. Keyword, sender, and emoji lists are shown as counts to keep a
// row short, and only non-default values appear (every message, from users
// and bots, is the default): ReadAutomation prints the lists in full.
function formatSlackTriggerSegments(
  config: AutomationTriggerConfig | undefined
): string {
  const channels = (config?.channels ?? []).map(
    (channel) => `#${channel.channelName}`
  );
  const patterns = config?.channelPatterns ?? [];
  const excluded =
    (config?.excludedKeywords?.length ?? 0) +
    (config?.excludedAuthors?.length ?? 0);
  const events = resolveSlackTriggerEvents(config);
  const reactsToEmoji = events.includes(SlackTriggerEvent.EmojiReactions);
  const isDefaultEvents =
    !reactsToEmoji &&
    events.includes(SlackTriggerEvent.UserMessages) &&
    events.includes(SlackTriggerEvent.BotMessages);
  return [
    'slack',
    ...(channels.length > 0 ? [`channels:${channels.join(',')}`] : []),
    ...(patterns.length > 0 ? [`patterns:${patterns.join(',')}`] : []),
    ...(isDefaultEvents ? [] : [`on:${events.join(',')}`]),
    ...(reactsToEmoji ? [`emojis:${config?.reactionEmojis?.length ?? 0}`] : []),
    ...(config?.keywords?.length ? [`keywords:${config.keywords.length}`] : []),
    ...(excluded > 0 ? [`excluded:${excluded}`] : []),
  ].join(' · ');
}

// Webhook automations store no cron, so the schedule slot carries their
// trigger shape instead: the receiver id (the URL and secret are revealed only
// at create/rotation) and the payload filter that decides which deliveries run.
function formatTriggerSegments(automation: Automation): string {
  switch (automation.triggerType) {
    case AutomationTriggerType.Webhook: {
      const webhookId = automation.triggerConfig?.webhookId;
      const payloadRegex = automation.triggerConfig?.payloadRegex;
      return [
        'webhook',
        ...(webhookId ? [`webhookId:${webhookId}`] : []),
        payloadRegex ? `filter:${payloadRegex}` : 'filter:none',
        `maxRunsPerHour:${automation.triggerConfig?.maxRunsPerHour ?? AUTOMATION_WEBHOOK_DEFAULT_MAX_RUNS_PER_HOUR}`,
      ].join(' · ');
    }
    case AutomationTriggerType.Slack:
      return formatSlackTriggerSegments(automation.triggerConfig);
    case AutomationTriggerType.Schedule:
    case AutomationTriggerType.CI:
      return automation.schedule;
    // The trigger names the mechanism only; which automations start this one
    // is stored as a reverse edge on each of them, so ReadAutomation looks
    // it up.
    case AutomationTriggerType.Automation:
      return 'after another automation';
    case AutomationTriggerType.Github:
      return 'github';
    default:
      return assertNever(automation.triggerType);
  }
}

// `nextAutomationIds` is the backend-maintained reverse index of the chained
// automations that list this one as a source, so the row of an automation
// that starts others carries their ids; the absent segment means the run
// ends the chain.
function formatNextAutomationsSegment(automation: Automation): string {
  const next = automation.nextAutomationIds;
  return next.length > 0 ? ` · starts-next:${next.join(',')}` : '';
}

/**
 * An automation's sources: the automations whose `nextAutomationIds` name
 * this one, resolved from the caller's list. The sources are authored on the
 * target but persisted only as that reverse index, so this is the only way a
 * read can answer "what triggers this automation?". An empty list means
 * something different per trigger: a chained automation without sources
 * never runs, so the line says how to fix that; a schedule, webhook, or
 * Slack automation still runs on its own trigger, so the line only confirms
 * that no other automation starts it.
 */
function formatChainSources(
  automation: Automation,
  result: Awaited<ReturnType<typeof findChainSources>>
): string {
  // The switch is the target's own field and travels with any read of it, so
  // it is shown whether or not the caller can enumerate the sources (a
  // shared automation's sources live on its owner's list, but a writer who
  // is not the owner can still flip the switch); it rides this line rather
  // than the row because it only matters for an automation something
  // starts. `passUpstreamContext` absent means on.
  const upstreamContext =
    automation.passUpstreamContext === false
      ? "Pass upstream context: off (runs start without the source run's output; edit it with passUpstreamContext: true to pass it)."
      : "Pass upstream context: on (runs receive the source run's outcome and final message).";
  if (result.coverage === 'other_owner') {
    return `Triggered by: not available (owned by another user; only their own list shows what triggers it). ${upstreamContext}`;
  }
  if (result.sources.length === 0) {
    const none =
      automation.triggerType === AutomationTriggerType.Automation
        ? 'Triggered by: nothing yet. Edit it with triggeredByAutomationIds to pick the automations that start it.'
        : 'Triggered by: no other automation; only its own trigger starts it.';
    // An opt-out made before any source exists (the forms allow it) would
    // otherwise be invisible until one chains in.
    return automation.passUpstreamContext === false
      ? `${none} ${upstreamContext}`
      : none;
  }
  return `Triggered by: ${result.sources.map((source) => `${source.name} (${source.id})`).join(', ')}. ${upstreamContext}`;
}

const SLACK_TRIGGER_EVENT_LABELS: Record<SlackTriggerEvent, string> = {
  [SlackTriggerEvent.UserMessages]: 'User messages',
  [SlackTriggerEvent.BotMessages]: 'Bot messages',
  [SlackTriggerEvent.EmojiReactions]: 'Emoji reactions',
};

// The full Slack trigger, one field per line, for the surfaces that show a
// single automation (read, create, edit); the row above only carries counts.
// Defaults are spelled out (user and bot messages, any message) so the caller can tell
// "unset" from "unknown" without consulting the backend's fallbacks. Settings
// kept but not in effect (emoji while reactions are off, message filters
// while no message event is on) are marked inactive, since an edit that turns
// their event back on reactivates them. The stored `autoRun` flag is
// deliberately not shown: the Slack runner never reads it (every active
// automation runs on a match; status is the switch), so reporting it would
// describe behavior that does not exist.
function formatSlackTriggerDetails(
  config: AutomationTriggerConfig | undefined
): string {
  const channels = (config?.channels ?? []).map(
    (channel) => `#${channel.channelName} (${channel.channelId})`
  );
  const patterns = config?.channelPatterns ?? [];
  const keywords = config?.keywords ?? [];
  const excludedKeywords = config?.excludedKeywords ?? [];
  const excludedAuthors = config?.excludedAuthors ?? [];
  const emojis = (config?.reactionEmojis ?? []).map((emoji) => `:${emoji}:`);
  const triggerEvents = resolveSlackTriggerEvents(config);
  const reactsToEmoji = triggerEvents.includes(
    SlackTriggerEvent.EmojiReactions
  );
  const filtersMessages = triggerEvents.some(
    (event) => event !== SlackTriggerEvent.EmojiReactions
  );
  const messageFilter = filtersMessages ? '' : ' (inactive)';
  const events = triggerEvents.map((event) =>
    event === SlackTriggerEvent.EmojiReactions
      ? `${SLACK_TRIGGER_EVENT_LABELS[event]} (${emojis.join(', ') || 'none'})`
      : SLACK_TRIGGER_EVENT_LABELS[event]
  );
  return [
    `Channels: ${channels.length > 0 ? channels.join(', ') : 'none'}`,
    ...(patterns.length > 0
      ? [`Channel patterns: ${patterns.join(', ')}`]
      : []),
    `Trigger on: ${events.join(', ')}`,
    ...(!reactsToEmoji && emojis.length > 0
      ? [`Reaction emojis (inactive): ${emojis.join(', ')}`]
      : []),
    ...(filtersMessages || keywords.length > 0
      ? [
          `Keywords${messageFilter}: ${keywords.length > 0 ? keywords.join(', ') : 'any message'}`,
        ]
      : []),
    ...(excludedKeywords.length > 0
      ? [`Excluded keywords${messageFilter}: ${excludedKeywords.join(', ')}`]
      : []),
    ...(excludedAuthors.length > 0
      ? [`Excluded senders${messageFilter}: ${excludedAuthors.join(', ')}`]
      : []),
  ].join('\n');
}

// Only the non-default audience is shown, so a create that flipped to
// org-shared (a service-account run does this by default) can be verified via
// ReadAutomation; the absent segment means private automation, private runs.
function formatVisibilitySegment(automation: Automation): string {
  const parts: string[] = [];
  if (automation.privacyLevel === AutomationPrivacyLevel.Organization) {
    parts.push('shared');
  }
  if (
    automation.triggerConfig?.sessionPrivacy ===
    SlackAutomationSessionPrivacy.Team
  ) {
    parts.push('team-sessions');
  }
  return parts.length > 0 ? ` · visibility:${parts.join(',')}` : '';
}

function formatDeliverySegment(
  targetSessionId: string | undefined,
  currentSessionId: string | undefined
): string {
  if (!targetSessionId) return '';
  return targetSessionId === currentSessionId
    ? ' · delivers:this-session'
    : ` · delivers:${targetSessionId}`;
}

function formatRemoteAutomation(
  automation: Automation,
  knownModelIds?: ReadonlySet<string>,
  currentSessionId?: string
): string {
  const runTarget = resolveAutomationRunTarget(automation);
  // Single-automation reads carry no Environment name; the id still lets the
  // agent confirm which Environment a create used.
  const target =
    runTarget.kind === 'unknown-execution-template'
      ? `Factory Environment ${runTarget.executionTemplateId}`
      : runTarget.kind === 'unknown-computer' && automation.targetSessionId
        ? // A BYOM computer carries no denormalized name; the shared session
          // still says where the runs go.
          automation.targetSessionId === currentSessionId
          ? "this session's computer"
          : "the target session's computer"
        : getAutomationRunTargetLabel(runTarget).text;
  const runs = automation.runCount ?? 0;
  const segments = formatModelSegments(automation, {
    location: 'remote',
    knownModelIds,
  });
  return `${automation.id} · ${automation.name} · ${automation.status} · ${formatTriggerSegments(automation)} · target:${target}${segments}${formatVisibilitySegment(automation)}${formatNextAutomationsSegment(automation)}${formatDeliverySegment(automation.targetSessionId, currentSessionId)} · #${runs}`;
}

// Relayed verbatim to the user: the secret is minted once and is not stored
// anywhere the agent can read it back. Unlike the web app's one-time reveal,
// a tool result is persisted in the session transcript and synced, so the
// secret is printed exactly once here (both auth forms and the curl sample
// refer back to it rather than repeating it) and the caller is told where it
// now lives.
//
// Both forms are spelled out because the receiver accepts either and the
// senders users reach for first cannot do the header one: a GitHub repository
// webhook's config takes only url/content_type/secret/insecure_ssl, with no
// field for a custom header. Offering the header alone walks those users into
// a dead end, and the secret is unrecoverable by the time they hit it.
function formatWebhookCredentials(
  webhook: AutomationWebhookCredentials
): string {
  const lines = [`Receiver URL: ${webhook.url}`];
  if (webhook.secret) {
    lines.push(
      `Secret: ${webhook.secret}`,
      'Give the user the URL and secret now: the secret is shown this once and can never be read back, only replaced by a rotation. It stays in this session transcript, so rotate it if that is not acceptable.',
      'Tell them how their sender should authenticate, substituting the secret above wherever <secret> appears:',
      `- Sender can set request headers (preferred): POST to ${webhook.url} with the header 'X-Webhook-Secret: <secret>'.`,
      `- Sender only accepts a URL: POST to ${webhook.url}?secret=<secret> instead. GitHub and most SaaS webhook settings have no field for custom headers, so this is the only form that works there. The secret then travels in the URL and can appear in that sender's logs and delivery history, so rotate it if it leaks.`,
      'Rotating issues a new secret and keeps the same receiver URL.',
      'Test it with:',
      `curl -X POST '${webhook.url}' -H 'Content-Type: application/json' -H 'X-Webhook-Secret: <secret>' -d '{"event":"test"}'`
    );
  }
  return lines.join('\n');
}

// The receiver URL is minted server-side and returned only by create and
// rotate; no read endpoint replays it. Deriving it here from the CLI's own API
// host would be a guess (a region host is not always the host the backend
// minted), and rotating to see it again would destroy a live secret, so point
// at the surface that does show it.
const WEBHOOK_URL_RECOVERY_NOTE =
  'Receiver URL: shown once at creation. To see it again, open the automation in the Factory web app; rotating the secret is not required and would break current senders.';

const MAX_DISPLAYED_DELIVERIES = 5;

function formatWebhookDeliveries(
  deliveries: AutomationWebhookDelivery[]
): string {
  if (deliveries.length === 0) {
    return 'Deliveries: none yet.';
  }
  const shown = deliveries.slice(0, MAX_DISPLAYED_DELIVERIES);
  // The endpoint returns a capped page, not the lifetime log, so the count is
  // only ever a floor: "of 50" would read as a total the automation never had.
  const header =
    deliveries.length > shown.length
      ? `Deliveries (${shown.length} most recent):`
      : `Deliveries (${deliveries.length}):`;
  const rows = shown.map((delivery) => {
    const reason = delivery.failureReason ? ` (${delivery.failureReason})` : '';
    return `- ${new Date(delivery.at).toISOString()} · ${delivery.status}${reason} · ${delivery.bodySizeBytes}B · sha256:${delivery.bodySha256}`;
  });
  return [header, ...rows].join('\n');
}

const MAX_RUN_ERROR_CHARS = 300;

function formatRunStartedAt(startedAt: number): string {
  // The hosted run history reports 0 for a session with no usable creation
  // time, which is not a start time either.
  return Number.isFinite(startedAt) && startedAt > 0
    ? new Date(startedAt).toISOString()
    : 'unknown start';
}

function formatRecentRun(run: RecentAutomationRun): string {
  const trigger = run.triggerSource ? ` · ${run.triggerSource}` : '';
  let line = `- ${formatRunStartedAt(run.startedAt)}${trigger} · ${run.status}`;
  if (run.failureReason) {
    const { label } = resolveAutomationRunFailureCopy(run.failureReason);
    line += ` · ${run.failureReason} (${label})`;
  }
  if (run.sessionId) {
    line += ` · session:${run.sessionId}`;
  }
  if (run.errorMessage) {
    line += ` · error: ${sanitizeInlineText(
      run.errorMessage.replace(/\s+/g, ' ').trim(),
      MAX_RUN_ERROR_CHARS
    )}`;
  }
  return line;
}

// Each reason is explained once, after the rows, so a streak of the same
// failure does not repeat its explanation on every row.
function formatFailureReasonLegend(runs: RecentAutomationRun[]): string[] {
  const reasons = [...new Set(runs.flatMap((run) => run.failureReason ?? []))];
  return reasons.flatMap((reason) => {
    const { label, description } = resolveAutomationRunFailureCopy(reason);
    return description ? [`- ${reason} (${label}): ${description}`] : [];
  });
}

function formatRecentRuns(
  history: RecentAutomationRuns,
  location: 'local' | 'remote'
): string {
  if (history.runs.length === 0) {
    return history.incomplete
      ? 'Recent runs: none listed from the newest page of run history, though the automation does have history.'
      : 'Recent runs: none yet.';
  }
  // The daemon records pre-session dispatch failures as runs; the cloud run
  // history is built from sessions, so it cannot list them.
  const header =
    location === 'remote'
      ? 'Recent runs (newest first; a run that failed before its session started is not listed):'
      : 'Recent runs (newest first):';
  const legend = formatFailureReasonLegend(history.runs);
  return [
    header,
    ...history.runs.map(formatRecentRun),
    ...(legend.length > 0 ? ['Failure reasons:', ...legend] : []),
  ].join('\n');
}

const RECENT_RUNS_OMITTED =
  'Recent runs: omitted so the prompt fits in this result.';

/**
 * The read's optional sections, in result order, that fit in the tool's
 * model-facing budget beside its required text and prompt. Over budget, the
 * result is cut in the middle, which would cut the prompt an edit has to
 * quote exactly, so the optional sections are what gets dropped: the run
 * history first (down to a short note that it was left out, then entirely),
 * the machine note last.
 */
function fitOptionalReadSections(
  head: string,
  prompt: string | null,
  recentRunsSection: string | undefined,
  ownMachine: boolean
): string[] {
  const budget = modelResultBudget(readAutomationCliTool);
  const fits = (sections: readonly (string | undefined)[]): boolean =>
    Buffer.byteLength(
      [head, ...sections, prompt].flatMap((part) => part ?? []).join('\n'),
      'utf8'
    ) <= budget;
  const machineNote =
    ownMachine && fits([OWN_MACHINE_NOTE]) ? OWN_MACHINE_NOTE : undefined;
  const runs =
    recentRunsSection === undefined
      ? undefined
      : [recentRunsSection, RECENT_RUNS_OMITTED].find((section) =>
          fits([section, machineNote])
        );
  return [runs, machineNote].flatMap((section) => section ?? []);
}

const MACHINE_INTERRUPTION_REASONS: ReadonlySet<string> =
  new Set<AutomationRunFailureReason>(['host_slept', 'daemon_restarted']);

/**
 * Whether the automation runs on the user's own machine: one on this machine,
 * or a cloud record of one that runs on a desktop. `machineId` decides where
 * runs execute; the display target would put a BYOM desktop's `computerId`
 * first and miss it. A CI automation runs in GitHub Actions, though a record
 * created without a target reads as local-class.
 */
function runsOnOwnMachine(
  read: Awaited<ReturnType<typeof readAutomation>>
): boolean {
  if (!read.automation) return false;
  if (read.location === 'local') return true;
  return (
    read.automation.triggerType !== AutomationTriggerType.CI &&
    isLocalAutomation(read.automation)
  );
}

/**
 * A side lookup's result, or why it could not be read. The automation itself
 * read fine, so failing the whole read would report it as unreadable over a
 * side lookup; the read still counts as a success, and `logFailure`'s warning
 * is the only signal that the lookup failed.
 */
async function settleSideLookup<T>(
  load: () => Promise<T>,
  logFailure: (cause: unknown) => void
): Promise<{ value: T } | { unavailable: string }> {
  try {
    return { value: await load() };
  } catch (error) {
    logFailure(error);
    return {
      unavailable: error instanceof Error ? error.message : String(error),
    };
  }
}

function formatSideLookup<T>(
  result: { value: T } | { unavailable: string },
  label: string,
  format: (value: T) => string
): string {
  return 'value' in result
    ? format(result.value)
    : `${label}: unavailable (${result.unavailable}).`;
}
function formatLocalAutomation(
  entry: AutomationEntry,
  knownModelIds?: ReadonlySet<string>,
  currentSessionId?: string
): string {
  const schedule = entry.schedule ?? 'n/a';
  const segments = formatModelSegments(entry, {
    location: 'local',
    knownModelIds,
  });
  // The uuid is the address the file and run-outcome tools take; the
  // directory name is shown for recognition and to open the folder.
  const id =
    entry.uuid === undefined ? entry.id : `${entry.uuid} (${entry.id})`;
  return `${id} · ${entry.name} · ${entry.status} · ${schedule}${segments}${formatDeliverySegment(entry.targetSessionId, currentSessionId)} · local`;
}

// A Slack automation's row carries counts only; the single-automation
// surfaces (read, and the read-back after create/edit) get the full trigger
// under it, so the caller can verify which channels were resolved.
async function formatReadAutomation(
  read: Awaited<ReturnType<typeof readAutomation>>,
  currentSessionId?: string
): Promise<string | null> {
  if (!read.automation) return null;
  const knownModelIds = read.automation.model
    ? await getKnownPinnableModelIds()
    : undefined;
  if (read.location === 'remote') {
    const row = formatRemoteAutomation(
      read.automation,
      knownModelIds,
      currentSessionId
    );
    return read.automation.triggerType === AutomationTriggerType.Slack
      ? `${row}\n${formatSlackTriggerDetails(read.automation.triggerConfig)}`
      : row;
  }
  return formatLocalAutomation(
    read.automation,
    knownModelIds,
    currentSessionId
  );
}

// Slack runs read `customPrompt` (the copy the web edit page shows too). The
// tags keep a composed prompt's own `## ` sections from reading as more tool
// output, which an edit would then drop. A local entry has no prompt when its
// daemon could not read HEARTBEAT.md.
function formatAutomationPrompt(
  read: Awaited<ReturnType<typeof readAutomation>>
): string | null {
  if (!read.automation) return null;
  const prompt =
    read.location === 'remote' &&
    read.automation.triggerType === AutomationTriggerType.Slack
      ? (read.automation.triggerConfig?.customPrompt ?? read.automation.prompt)
      : read.automation.prompt;
  if (prompt === undefined) {
    return "Prompt: not available from this machine's daemon.";
  }
  return `Prompt:\n<prompt>\n${prompt}\n</prompt>`;
}

/**
 * Reads an automation back after a mutation that has already landed, degrading
 * to a note instead of throwing. A create or rotation result can carry a
 * one-time webhook secret that no later call can recover, so a failing
 * confirmation read must not discard the result it belongs to.
 */
async function describeMutatedAutomation(
  executionLocation: 'local' | 'remote',
  automationId: string,
  currentSessionId?: string
): Promise<{ formatted: string | null; readError?: string }> {
  try {
    const read = await readAutomation(executionLocation, automationId);
    return { formatted: await formatReadAutomation(read, currentSessionId) };
  } catch (error) {
    logWarn('[Tool] Failed to read an automation back after a mutation', {
      automationId,
      cause: error,
    });
    const message = error instanceof Error ? error.message : String(error);
    return { formatted: null, readError: message };
  }
}

function emitError(
  tool: AutomationToolName,
  location: 'local' | 'remote',
  error: unknown
): DraftToolFeedback<string> {
  logAutomationTool(tool, 'failure', location);
  const message = error instanceof Error ? error.message : String(error);
  return {
    type: DraftToolFeedbackType.Result,
    isError: true,
    errorType: ToolExecutionErrorType.InvalidParameterLLMError,
    userError: message,
    llmError: message,
  };
}

// Where the chosen channels go next: the create tool takes the whole set,
// the edit tool takes the change to the current one.
const SLACK_CHANNEL_CHOICE_FOLLOW_UP = {
  create: 'pass names or ids as slackChannels',
  edit: 'pass names or ids as addSlackChannels / removeSlackChannels',
} as const;
type SlackChannelChoiceFollowUp = keyof typeof SLACK_CHANNEL_CHOICE_FOLLOW_UP;

function formatSlackChannelChoices(
  choices: SlackChannelChoices,
  nameFilter: string | undefined,
  followUp: SlackChannelChoiceFollowUp
): string {
  const { configuredChannelIds } = choices;
  if (choices.channels.length === 0) {
    return 'No Slack channels are visible to the Factory Slack app. Ask the user to run /invite for the app in each channel to watch, then choose again.';
  }
  const filter = nameFilter?.toLowerCase();
  const channels = filter
    ? choices.channels.filter((channel) =>
        channel.name.toLowerCase().includes(filter)
      )
    : choices.channels;
  if (channels.length === 0) {
    return `No Slack channel visible to the Factory Slack app has "${nameFilter}" in its name. Call again without nameFilter to see every channel.`;
  }
  const lines = channels.map((channel) =>
    describeSlackChannel(
      channel,
      configuredChannelIds.has(channel.id) ? ['configured'] : []
    )
  );
  const configured =
    configuredChannelIds.size > 0
      ? ' Channels marked "configured" already trigger this automation.'
      : '';
  const matching = filter ? ` matching "${nameFilter}"` : '';
  return [
    `${channels.length} Slack channel${channels.length === 1 ? '' : 's'}${matching} visible to the Factory Slack app (private channels are limited to the ones the user belongs to). Confirm the channel set with the user in text, then ${SLACK_CHANNEL_CHOICE_FOLLOW_UP[followUp]}.${configured} A channel the app has not been invited to never appears: ask the user to run /invite in it.`,
    ...lines,
  ].join('\n');
}

/**
 * The picker request the terminal renders. Channel names never contain
 * spaces, so the label doubles as the search key. Always multi-select: an
 * automation may watch several channels, and picking one is just Space then
 * Enter.
 */
function buildSlackChannelPickerRequest(
  toolCallId: string,
  choices: SlackChannelChoices,
  selectedIds: readonly string[],
  initialSearch: string | undefined
): PickOptionsRequestParams {
  const { t } = getI18n();
  const bot = choices.botMentionName;
  const privateLabel = t('common:slackChannelPicker.private');
  const publicLabel = t('common:slackChannelPicker.public');
  return {
    toolCallId,
    title: bot
      ? t('common:slackChannelPicker.title', { bot })
      : t('common:slackChannelPicker.titleGeneric'),
    hint: bot
      ? t('common:slackChannelPicker.inviteHint', { bot })
      : t('common:slackChannelPicker.inviteHintGeneric'),
    emptyText: bot
      ? t('common:slackChannelPicker.empty', { bot })
      : t('common:slackChannelPicker.emptyGeneric'),
    rows: choices.channels
      .toSorted((a, b) =>
        a.name.toLowerCase().localeCompare(b.name.toLowerCase())
      )
      .map((channel) => ({
        id: channel.id,
        label: `#${channel.name}`,
        detail: `${channel.id} · ${channel.is_private ? privateLabel : publicLabel}`,
      })),
    multi: true,
    preselectedIds: [...selectedIds],
    ...(initialSearch ? { initialSearch } : {}),
  };
}

/**
 * The user's confirmed selection for the model: the chosen channels, then on
 * an edit the change against the automation's current channels, so it can be
 * applied as add/remove lists without the model re-deriving it.
 */
function formatSlackChannelSelection(
  choices: SlackChannelChoices,
  selectedIds: readonly string[],
  followUp: SlackChannelChoiceFollowUp
): string {
  const selected = new Set(selectedIds);
  const chosen = choices.channels.filter((channel) => selected.has(channel.id));
  const describe = (channels: SlackChannelChoices['channels']) =>
    channels.map((channel) => describeSlackChannel(channel));
  const lines =
    chosen.length === 0
      ? ['The user confirmed an empty selection: no Slack channels.']
      : [
          `The user selected ${chosen.length} Slack ${chosen.length === 1 ? 'channel' : 'channels'}; ${SLACK_CHANNEL_CHOICE_FOLLOW_UP[followUp]}:`,
          ...describe(chosen),
        ];
  if (followUp === 'edit') {
    const current = choices.configuredChannelIds;
    const listed = new Map(
      choices.channels.map((channel) => [channel.id, channel])
    );
    const added = chosen.filter((channel) => !current.has(channel.id));
    const removed = choices.channels.filter(
      (channel) => current.has(channel.id) && !selected.has(channel.id)
    );
    // The picker cannot offer a channel the app has left, so such a current
    // channel was neither kept nor dropped by the user.
    const unavailable = [...current].filter((id) => !listed.has(id));
    lines.push(
      '',
      `Added to the automation's current channels: ${added.length > 0 ? describe(added).join(', ') : 'none'}`,
      `Removed from the automation's current channels: ${removed.length > 0 ? describe(removed).join(', ') : 'none'}`
    );
    if (unavailable.length > 0) {
      lines.push(
        `Current channels the picker could not offer (the Factory Slack app is not in them; treat as unchanged): ${unavailable.join(', ')}`
      );
    }
  }
  return lines.join('\n');
}

// The channel list needs a bot token: the backend answers 401 when the org has
// no Slack installation and 400 when Slack rejects the token, and only the
// org's Slack settings can fix either. Other failures (403 role checks, 429,
// 5xx, network) are relayed as-is: reconnecting would not help.
const SLACK_CONNECT_HINT =
  'Connect Slack under Settings > Integrations > Slack.';
const SLACK_CONNECT_HINT_STATUSES: ReadonlySet<number> = new Set([400, 401]);

function emitSlackChannelChoiceError(
  error: unknown
): DraftToolFeedback<string> {
  return emitError(
    'choose_slack_channels',
    'remote',
    isFetchError(error) &&
      SLACK_CONNECT_HINT_STATUSES.has(error.response.status)
      ? `${error.message} ${SLACK_CONNECT_HINT}`
      : error
  );
}

/**
 * Asks the user to pick from the choices; resolves undefined when the
 * session's client could not show the picker (a failed round trip rather
 * than the user's Esc, which aborts the turn like any other interrupt).
 */
async function requestSlackChannelPick(
  dependencies: CliClientToolDependencies,
  request: PickOptionsRequestParams
): Promise<PickOptionsResult | undefined> {
  try {
    return await withMissionAwaitingUserInput(() =>
      requestPickerSelection(
        dependencies.toolCallId,
        request,
        dependencies.abortSignal,
        dependencies.sessionId
      )
    );
  } catch (error) {
    if (error instanceof ToolAbortError) {
      throw error;
    }
    logWarn(
      '[Tool] Slack channel picker failed; answering with the channel list',
      {
        sessionId: dependencies.sessionId,
        toolCallId: dependencies.toolCallId,
        cause: error,
      }
    );
    return undefined;
  }
}

/**
 * Shared by the create and edit executors: the channel choice is a read that
 * the tool answers in place of its mutation, so it is counted and reported as
 * its own operation. A person at the terminal picks in the picker; any other
 * session, and a call from inside Script (a program cannot wait on a person),
 * gets the list to confirm in text.
 */
async function* emitSlackChannelChoice(
  dependencies: CliClientToolDependencies,
  load: () => Promise<SlackChannelChoices>,
  rawNameFilter: string | undefined,
  followUp: SlackChannelChoiceFollowUp
): AsyncGenerator<DraftToolFeedback<string>> {
  // The schema's trim only validates; the executor gets the input as written.
  // A leading `#` is dropped like on a channel reference, since the listing
  // itself prints names that way.
  const nameFilter = rawNameFilter?.trim().replace(/^#/, '') || undefined;
  let choices: SlackChannelChoices;
  try {
    choices = await load();
  } catch (error) {
    yield emitSlackChannelChoiceError(error);
    return;
  }
  let mode: SlackChannelChoiceMode = 'list';
  let selection: string | undefined;
  if (dependencies.programmaticExecution !== true && canSessionAskUser()) {
    // Hooks learn the CLI is blocked on the user, as for AskUser and
    // permission prompts. No channel data in the message (CMEK policy).
    await emitNotificationHook({
      message: 'Factory CLI is asking the user to pick Slack channels',
      notificationType: 'elicitation_dialog',
      sessionId: dependencies.sessionId,
      abortSignal: dependencies.abortSignal,
    });
    // Ctrl+R in the picker resolves with `refresh`: the choices are reloaded
    // and the picker reopened for the same tool call with the selection so
    // far kept.
    let selectedIds: readonly string[] = [...choices.configuredChannelIds];
    for (;;) {
      const result = await requestSlackChannelPick(
        dependencies,
        buildSlackChannelPickerRequest(
          dependencies.toolCallId,
          choices,
          selectedIds,
          nameFilter
        )
      );
      if (!result) {
        mode = 'picker_fallback';
        break;
      }
      if (!result.refresh) {
        mode = 'picker';
        selection = formatSlackChannelSelection(
          choices,
          result.selectedIds,
          followUp
        );
        break;
      }
      selectedIds = result.selectedIds;
      try {
        choices = await load();
      } catch (error) {
        yield emitSlackChannelChoiceError(error);
        return;
      }
    }
  }
  logAutomationTool('choose_slack_channels', 'success', 'remote', mode);
  yield {
    type: DraftToolFeedbackType.Result,
    isError: false,
    value:
      selection ?? formatSlackChannelChoices(choices, nameFilter, followUp),
  };
}

function createCreateAutomationExecutor(): ClientToolExecutor<
  CliClientSpecificToolDependencies,
  string,
  never,
  AutomationCreateParams
> {
  return {
    async *execute(
      dependencies: CliClientToolDependencies,
      parameters: AutomationCreateParams
    ): AsyncGenerator<DraftToolFeedback<string>> {
      if (dependencies.abortSignal?.aborted) {
        throw new ToolAbortError();
      }
      if (parameters.chooseSlackChannels) {
        yield* emitSlackChannelChoice(
          dependencies,
          () => listSlackChannelsForCreate(),
          parameters.nameFilter,
          'create'
        );
        return;
      }
      if (parameters.workstreamId !== undefined) {
        // Dispatchers skip workstream-linked automations, so a linked create
        // would never run.
        yield emitError(
          'create',
          parameters.executionLocation,
          'workstreamId is not supported: an automation linked to a workstream never runs. Create it without workstreamId.'
        );
        return;
      }
      let executionLocation = parameters.executionLocation;
      try {
        let targetSessionId: string | undefined;
        if (parameters.deliverToSessionId !== undefined) {
          assertSessionTargetCompatible(parameters);
          const target = await resolveDeliveryTarget({
            deliverToSessionId: parameters.deliverToSessionId,
            currentSessionId: dependencies.sessionId,
          });
          executionLocation = target.executionLocation;
          targetSessionId = target.targetSessionId;
        }
        // A shared-session run uses the target session's own model.
        const ignoresModel = targetSessionId !== undefined;
        let model = ignoresModel ? undefined : parameters.model;
        let modelNote: string | undefined =
          ignoresModel &&
          (parameters.model !== undefined ||
            parameters.reasoningEffort !== undefined)
            ? SHARED_SESSION_MODEL_IGNORED_NOTE
            : undefined;
        if (model && model.trim()) {
          const resolution = await resolveAutomationModelInput(
            model,
            executionLocation
          );
          if (resolution.outcome === 'no-match') {
            yield emitError('create', executionLocation, resolution.message);
            return;
          }
          model = resolution.modelId;
          modelNote = resolution.note;
        }
        const result = await createAutomation({
          executionLocation,
          name: parameters.name,
          trigger: parameters.trigger,
          schedule: parameters.schedule,
          triggeredByAutomationIds: parameters.triggeredByAutomationIds,
          passUpstreamContext: parameters.passUpstreamContext,
          payloadRegex: parameters.payloadRegex,
          maxRunsPerHour: parameters.maxRunsPerHour,
          slackChannels: parameters.slackChannels,
          slackChannelPatterns: parameters.slackChannelPatterns,
          triggerOn: parameters.triggerOn,
          reactionEmojis: parameters.reactionEmojis,
          messageSource: parameters.messageSource,
          keywords: parameters.keywords,
          excludedKeywords: parameters.excludedKeywords,
          excludedAuthors: parameters.excludedAuthors,
          templateId: parameters.templateId,
          prompt: parameters.prompt,
          status: parameters.status,
          description: parameters.description,
          model,
          reasoningEffort: ignoresModel
            ? undefined
            : parameters.reasoningEffort,
          visualizationInstruction: parameters.visualization_instruction,
          memoryInstruction: parameters.memory_instruction,
          computerId: parameters.computerId,
          computerName: parameters.computerName,
          environmentId: parameters.environmentId,
          environmentName: parameters.environmentName,
          executionTemplateId: parameters.executionTemplateId,
          executionTemplateName: parameters.executionTemplateName,
          runAsServiceAccountId: parameters.runAsServiceAccountId,
          runAsServiceAccountName: parameters.runAsServiceAccountName,
          privacyLevel: parameters.privacyLevel,
          sessionPrivacy: parameters.sessionPrivacy,
          workstreamId: parameters.workstreamId,
          tags: parameters.tags,
          creationSource: AutomationCreationSource.Cli,
          creationSessionId: dependencies.sessionId,
          targetSessionId,
        });
        const { formatted, readError } = await describeMutatedAutomation(
          executionLocation,
          result.automationId,
          dependencies.sessionId
        );
        const noun =
          executionLocation === 'remote'
            ? parameters.trigger === 'slack'
              ? 'Slack automation'
              : 'Cloud automation'
            : 'Automation';
        let value = formatted
          ? `${noun} created:\n${formatted}`
          : `${noun} ${result.automationId} created.`;
        if (readError) {
          value += `\nReading it back to confirm the details failed: ${readError}`;
        }
        if (result.webhook) {
          value += `\n${formatWebhookCredentials(result.webhook)}`;
        }
        if (result.maxRunsPerHourNote) {
          value += `\n${result.maxRunsPerHourNote}`;
        }
        if (result.passUpstreamContextNote) {
          value += `\n${result.passUpstreamContextNote}`;
        }
        if (modelNote) {
          value += `\n${modelNote}`;
        }
        if (result.runAsNote) {
          value += `\n${result.runAsNote}`;
        }
        if (result.targetNote) {
          value += `\n${result.targetNote}`;
        }
        if (result.visibilityNote) {
          value += `\n${result.visibilityNote}`;
        }
        if (result.runNote) {
          value += `\n${result.runNote}`;
        }
        if (result.schedulerNote) {
          value += `\n${result.schedulerNote}`;
        }
        logAutomationTool('create', 'success', executionLocation);
        yield {
          type: DraftToolFeedbackType.Result,
          isError: false,
          value,
          ...(result.schedulerReminder
            ? { llmReminders: [result.schedulerReminder] }
            : {}),
        };
      } catch (error) {
        yield emitError('create', executionLocation, error);
      }
    },
  };
}

function createListAutomationsExecutor(): ClientToolExecutor<
  CliClientSpecificToolDependencies,
  string,
  never,
  AutomationListParams
> {
  return {
    async *execute(
      dependencies: CliClientToolDependencies,
      parameters: AutomationListParams
    ): AsyncGenerator<DraftToolFeedback<string>> {
      if (dependencies.abortSignal?.aborted) {
        throw new ToolAbortError();
      }
      try {
        const listed = await listAutomations(parameters.executionLocation);
        const knownModelIds = listed.automations.some((a) => a.model)
          ? await getKnownPinnableModelIds()
          : undefined;
        let value: string;
        if (listed.location === 'remote') {
          value =
            listed.automations.length > 0
              ? listed.automations
                  .map((a) =>
                    formatRemoteAutomation(
                      a,
                      knownModelIds,
                      dependencies.sessionId
                    )
                  )
                  .join('\n')
              : 'No cloud automations.';
        } else {
          value =
            listed.automations.length > 0
              ? listed.automations
                  .map((a) =>
                    formatLocalAutomation(
                      a,
                      knownModelIds,
                      dependencies.sessionId
                    )
                  )
                  .join('\n')
              : 'No local automations.';
        }
        logAutomationTool('list', 'success', parameters.executionLocation);
        yield { type: DraftToolFeedbackType.Result, isError: false, value };
      } catch (error) {
        yield emitError('list', parameters.executionLocation, error);
      }
    },
  };
}

function createReadAutomationExecutor(): ClientToolExecutor<
  CliClientSpecificToolDependencies,
  string,
  never,
  AutomationReadParams
> {
  return {
    async *execute(
      dependencies: CliClientToolDependencies,
      parameters: AutomationReadParams
    ): AsyncGenerator<DraftToolFeedback<string>> {
      if (dependencies.abortSignal?.aborted) {
        throw new ToolAbortError();
      }
      // Tool inputs reach the executor unparsed, and a lookup matches the id
      // exactly, so a stray space or newline around it would miss.
      const automationId = parameters.automationId.trim();
      try {
        const read = await readAutomation(
          parameters.executionLocation,
          automationId
        );
        const formatted = await formatReadAutomation(
          read,
          dependencies.sessionId
        );
        const noun =
          parameters.executionLocation === 'remote'
            ? 'Cloud automation'
            : 'Local automation';
        let value = formatted ?? `${noun} ${automationId} was not found.`;
        const cloudAutomation =
          read.location === 'remote' ? read.automation : null;
        const lookupMetadata = (cause: unknown) => ({
          automationId: read.automation?.id ?? automationId,
          cause,
        });
        // The lookups are independent, so they run together; each one that
        // fails reports itself as unavailable without failing the read.
        const [chainSources, deliveries, recentRuns] = await Promise.all([
          // Every remote automation except a CI one can be started by others
          // (a scheduled, webhook, or Slack automation keeps its own trigger
          // and also runs after its sources), and EditAutomation replaces the
          // whole source list, so each of them must show its current sources
          // or an edit would silently drop edges. The sources are persisted
          // as the reverse edge on each source, which no endpoint serves
          // directly; the only way to show them is scanning the caller's own
          // list for `nextAutomationIds` containing this id. One extra list
          // request per remote read is the cost of showing it.
          cloudAutomation &&
          cloudAutomation.triggerType !== AutomationTriggerType.CI
            ? settleSideLookup(
                () => findChainSources(cloudAutomation),
                (cause) =>
                  logWarn(
                    '[Tool] Failed to resolve the automations that start this one',
                    lookupMetadata(cause)
                  )
              )
            : undefined,
          // Only the delivery log explains a webhook automation that received
          // a delivery and did not run (filtered, deduped, capped, skipped).
          cloudAutomation?.triggerType === AutomationTriggerType.Webhook
            ? settleSideLookup(
                () => readWebhookDeliveries(cloudAutomation),
                (cause) =>
                  logWarn(
                    '[Tool] Failed to read webhook deliveries',
                    lookupMetadata(cause)
                  )
              )
            : undefined,
          read.automation
            ? settleSideLookup(
                () => readRecentAutomationRuns(read),
                (cause) =>
                  logWarn(
                    '[Tool] Failed to read automation run history',
                    lookupMetadata(cause)
                  )
              )
            : undefined,
        ]);
        if (cloudAutomation && chainSources) {
          value += `\n${formatSideLookup(chainSources, 'Triggered by', (sources) => formatChainSources(cloudAutomation, sources))}`;
        }
        if (deliveries) {
          value += `\n${WEBHOOK_URL_RECOVERY_NOTE}\n${formatSideLookup(deliveries, 'Deliveries', formatWebhookDeliveries)}`;
        }
        const recentRunsSection = recentRuns
          ? formatSideLookup(recentRuns, 'Recent runs', (history) =>
              formatRecentRuns(history, read.location)
            )
          : undefined;
        const ownMachine = runsOnOwnMachine(read);
        const prompt = formatAutomationPrompt(read);
        for (const section of fitOptionalReadSections(
          value,
          prompt,
          recentRunsSection,
          ownMachine
        )) {
          value += `\n${section}`;
        }
        const machineReminder =
          ownMachine &&
          recentRuns &&
          'value' in recentRuns &&
          recentRuns.value.runs.some(
            (run) =>
              run.failureReason !== undefined &&
              MACHINE_INTERRUPTION_REASONS.has(run.failureReason)
          )
            ? MACHINE_INTERRUPTION_REMINDER
            : undefined;
        if (prompt) {
          value += `\n${prompt}`;
        }
        logAutomationTool('read', 'success', parameters.executionLocation);
        yield {
          type: DraftToolFeedbackType.Result,
          isError: false,
          value,
          ...(machineReminder ? { llmReminders: [machineReminder] } : {}),
        };
      } catch (error) {
        yield emitError('read', parameters.executionLocation, error);
      }
    },
  };
}

function createEditAutomationExecutor(): ClientToolExecutor<
  CliClientSpecificToolDependencies,
  string,
  never,
  AutomationEditParams
> {
  return {
    async *execute(
      dependencies: CliClientToolDependencies,
      parameters: AutomationEditParams
    ): AsyncGenerator<DraftToolFeedback<string>> {
      if (dependencies.abortSignal?.aborted) {
        throw new ToolAbortError();
      }
      const automationId = parameters.automationId.trim();
      if (parameters.chooseSlackChannels) {
        yield* emitSlackChannelChoice(
          dependencies,
          () =>
            listSlackChannelsForEdit({
              executionLocation: parameters.executionLocation,
              automationId,
            }),
          parameters.nameFilter,
          'edit'
        );
        return;
      }
      try {
        // An explicit empty string clears the pin; only non-empty inputs
        // go through catalog resolution.
        let model = parameters.model;
        let modelNote: string | undefined;
        if (model !== undefined && model.trim() !== '') {
          const resolution = await resolveAutomationModelInput(
            model,
            parameters.executionLocation
          );
          if (resolution.outcome === 'no-match') {
            // A shared-session automation ignores the model anyway, so an
            // unknown one must not block the rest of the edit. The raw value
            // is passed on for the service to drop with its note: removing it
            // here would leave a model-only edit with no field to update.
            const existing = await readAutomation(
              parameters.executionLocation,
              automationId
            );
            if (!existing.automation?.targetSessionId) {
              yield emitError(
                'edit',
                parameters.executionLocation,
                resolution.message
              );
              return;
            }
          } else {
            model = resolution.modelId;
            modelNote = resolution.note;
          }
        }
        const edit = await editAutomation({
          executionLocation: parameters.executionLocation,
          automationId,
          name: parameters.name,
          description: parameters.description,
          schedule: parameters.schedule,
          payloadRegex: parameters.payloadRegex,
          maxRunsPerHour: parameters.maxRunsPerHour,
          rotateWebhookSecret: parameters.rotateWebhookSecret,
          prompt: parameters.prompt,
          model,
          reasoningEffort: parameters.reasoningEffort,
          status: parameters.status,
          computerId: parameters.computerId,
          triggeredByAutomationIds: parameters.triggeredByAutomationIds,
          passUpstreamContext: parameters.passUpstreamContext,
          deliverToSessionId:
            parameters.deliverToSessionId === undefined
              ? undefined
              : resolveSessionReference(
                  parameters.deliverToSessionId,
                  dependencies.sessionId
                ),
          addSlackChannels: parameters.addSlackChannels,
          removeSlackChannels: parameters.removeSlackChannels,
          addSlackChannelPatterns: parameters.addSlackChannelPatterns,
          removeSlackChannelPatterns: parameters.removeSlackChannelPatterns,
          addKeywords: parameters.addKeywords,
          removeKeywords: parameters.removeKeywords,
          addExcludedKeywords: parameters.addExcludedKeywords,
          removeExcludedKeywords: parameters.removeExcludedKeywords,
          addExcludedAuthors: parameters.addExcludedAuthors,
          removeExcludedAuthors: parameters.removeExcludedAuthors,
          triggerOn: parameters.triggerOn,
          addReactionEmojis: parameters.addReactionEmojis,
          removeReactionEmojis: parameters.removeReactionEmojis,
          messageSource: parameters.messageSource,
        });
        const { formatted, readError } = await describeMutatedAutomation(
          parameters.executionLocation,
          automationId,
          dependencies.sessionId
        );
        const noun =
          parameters.executionLocation === 'remote'
            ? edit.triggerType === AutomationTriggerType.Slack
              ? 'Slack automation'
              : 'Cloud automation'
            : 'Automation';
        let value = formatted
          ? `${noun} updated:\n${formatted}`
          : `${noun} ${automationId} updated.`;
        if (readError) {
          value += `\nReading it back to confirm the details failed: ${readError}`;
        }
        if (edit.webhook) {
          value += `\nSecret rotated; the previous one no longer verifies.\n${formatWebhookCredentials(edit.webhook)}`;
        }
        if (edit.rotationError) {
          value += `\nThe fields above were updated, but the secret rotation failed: ${edit.rotationError}. The current secret still verifies; retry the rotation on its own.`;
        }
        if (edit.maxRunsPerHourNote) {
          value += `\n${edit.maxRunsPerHourNote}`;
        }
        if (edit.passUpstreamContextNote) {
          value += `\n${edit.passUpstreamContextNote}`;
        }
        // A dropped model makes its resolution note moot.
        const editModelNote = edit.modelNote ?? modelNote;
        if (editModelNote) {
          value += `\n${editModelNote}`;
        }
        logAutomationTool(
          'edit',
          edit.rotationError ? 'partial' : 'success',
          parameters.executionLocation
        );
        yield { type: DraftToolFeedbackType.Result, isError: false, value };
      } catch (error) {
        yield emitError('edit', parameters.executionLocation, error);
      }
    },
  };
}

function createDeleteAutomationExecutor(): ClientToolExecutor<
  CliClientSpecificToolDependencies,
  string,
  never,
  AutomationDeleteParams
> {
  return {
    async *execute(
      dependencies: CliClientToolDependencies,
      parameters: AutomationDeleteParams
    ): AsyncGenerator<DraftToolFeedback<string>> {
      if (dependencies.abortSignal?.aborted) {
        throw new ToolAbortError();
      }
      const automationId = parameters.automationId.trim();
      try {
        await deleteAutomation(parameters.executionLocation, automationId);
        const value =
          parameters.executionLocation === 'remote'
            ? `Cloud automation ${automationId} deleted.`
            : `Local automation ${automationId} deleted.`;
        logAutomationTool('delete', 'success', parameters.executionLocation);
        yield { type: DraftToolFeedbackType.Result, isError: false, value };
      } catch (error) {
        yield emitError('delete', parameters.executionLocation, error);
      }
    },
  };
}

// A refusal is a normal result, not an error: the caller (often another
// automation's run) gets told why the target did not start and is steered
// away from an immediate retry.
function createRunAutomationExecutor(): ClientToolExecutor<
  CliClientSpecificToolDependencies,
  string,
  never,
  AutomationRunParams
> {
  return {
    async *execute(
      dependencies: CliClientToolDependencies,
      parameters: AutomationRunParams
    ): AsyncGenerator<DraftToolFeedback<string>> {
      if (dependencies.abortSignal?.aborted) {
        throw new ToolAbortError();
      }
      try {
        const run = await runAutomation(
          parameters,
          getToolAutomationRunContext(dependencies)
        );
        // A name call gets the resolved id back so the caller can reuse it.
        const started =
          parameters.automationId !== undefined
            ? run.automationId
            : `"${run.name}" (${run.automationId})`;
        let value = `Started run of automation ${started}${run.sessionId ? `; sessionId ${run.sessionId}` : ''}. The run continues on its own; this tool does not wait for it.`;
        if (run.isPaused) {
          value += ' Note: the automation is paused; this run started anyway.';
        }
        if (run.isWebhook) {
          value += ' Note: webhook automation, run without a delivery payload.';
        }
        if (run.nextAutomationIds.length > 0) {
          value += ` When it ends it starts: ${run.nextAutomationIds.join(', ')}.`;
        }
        logRunAutomationTool('started');
        yield { type: DraftToolFeedbackType.Result, isError: false, value };
      } catch (error) {
        const failure = classifyRunAutomationError(parameters, error);
        logRunAutomationTool(failure.outcome, failure.reason);
        if (failure.outcome === 'refused') {
          yield {
            type: DraftToolFeedbackType.Result,
            isError: false,
            value: `Refused: ${failure.detail}. ${describeRefusalNextStep(failure.reason)}`,
          };
          return;
        }
        yield {
          type: DraftToolFeedbackType.Result,
          isError: true,
          errorType:
            failure.reason === 'invalid_input'
              ? ToolExecutionErrorType.InvalidParameterLLMError
              : ToolExecutionErrorType.ExternalAPIError,
          userError: failure.detail,
          llmError: failure.detail,
        };
      }
    },
  };
}

// The prompt itself is long and identical to what the web template card
// applies; the agent only needs to know it is preset so it does not write one.
function formatAutomationTemplate(preset: AutomationTemplatePreset): string {
  const presets = ['name', 'prompt (built-in)'];
  if (preset.triggerOn) {
    presets.push(`triggerOn=${JSON.stringify(preset.triggerOn)}`);
  }
  if (preset.sessionPrivacy) {
    presets.push(`sessionPrivacy=${preset.sessionPrivacy}`);
  }
  const example =
    preset.trigger === 'slack'
      ? `CreateAutomation({ trigger: "slack", templateId: "${preset.id}", slackChannels: [...] })`
      : `CreateAutomation({ trigger: "${preset.trigger}", templateId: "${preset.id}", ... })`;
  return [
    `${preset.id} · ${preset.trigger} · ${preset.name}`,
    `  ${preset.description}`,
    `  presets: ${presets.join(', ')}; explicit inputs override each one`,
    `  use: ${example}`,
  ].join('\n');
}

function formatAutomationTemplatesResult(
  parameters: AutomationTemplatesListParams
): string {
  const templates = Object.values(AUTOMATION_TEMPLATE_PRESETS).filter(
    (preset) => !parameters.trigger || preset.trigger === parameters.trigger
  );
  if (templates.length === 0) {
    return `No automation templates for trigger "${parameters.trigger}".`;
  }
  return [
    'Automation templates (pass the id as templateId to CreateAutomation):',
    ...templates.map(formatAutomationTemplate),
  ].join('\n');
}

function createListAutomationTemplatesExecutor(): ClientToolExecutor<
  CliClientSpecificToolDependencies,
  string,
  never,
  AutomationTemplatesListParams
> {
  return {
    async *execute(
      dependencies: CliClientToolDependencies,
      parameters: AutomationTemplatesListParams
    ): AsyncGenerator<DraftToolFeedback<string>> {
      if (dependencies.abortSignal?.aborted) {
        throw new ToolAbortError();
      }
      yield {
        type: DraftToolFeedbackType.Result,
        isError: false,
        value: formatAutomationTemplatesResult(parameters),
      };
    },
  };
}

export function registerAutomationTools(): void {
  getTUIToolRegistry().register({
    tool: listAutomationTemplatesCliTool,
    executorFactory: createListAutomationTemplatesExecutor,
  });
  // Destructured from the shared tuple so the tools registered here are the
  // ones `/automations` enables, in the same order.
  const [create, list, read, edit, remove, run] =
    AUTOMATION_MANAGEMENT_CLI_TOOLS;
  getTUIToolRegistry().register({
    tool: create,
    executorFactory: createCreateAutomationExecutor,
  });
  getTUIToolRegistry().register({
    tool: list,
    executorFactory: createListAutomationsExecutor,
  });
  getTUIToolRegistry().register({
    tool: read,
    executorFactory: createReadAutomationExecutor,
  });
  getTUIToolRegistry().register({
    tool: edit,
    executorFactory: createEditAutomationExecutor,
  });
  getTUIToolRegistry().register({
    tool: remove,
    executorFactory: createDeleteAutomationExecutor,
  });
  getTUIToolRegistry().register({
    tool: run,
    executorFactory: createRunAutomationExecutor,
  });
}
