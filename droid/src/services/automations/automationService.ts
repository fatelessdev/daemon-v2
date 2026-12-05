import { v4 as uuidv4 } from 'uuid';

import {
  Automation,
  AutomationStatus,
  AutomationTriggerType,
  CreateAutomationRequestInput,
  SlackAutomationSessionPrivacy,
  UpdateAutomationRequest,
} from '@factory/common/api/v0/automations';
import {
  AUTOMATION_PAYLOAD_REGEX_INVALID_MESSAGE,
  AUTOMATION_WEBHOOK_DEFAULT_MAX_RUNS_PER_HOUR,
  AutomationPrivacyLevel,
  AutomationTemplateId,
} from '@factory/common/automations';
import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { MachineConnectionType } from '@factory/common/session';
import { runsLocalAutomationSchedules } from '@factory/daemon-core/automations';
import {
  AutomationEditToolInputSchema,
  AutomationRunToolInputSchema,
  CURRENT_SESSION_REFERENCE,
  requestedSlackEditFields,
  requestedWebhookEditField,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  normalizeSandboxEnvironmentTarget,
  type SandboxEnvironmentTargetAliases,
} from '@factory/droid-sdk-core/protocol/shared';
import { logWarn } from '@factory/logging';
import { FetchError, MetaError } from '@factory/logging/errors';
import { getFlag } from '@factory/runtime/feature-flags';
import { getHostIdentityService } from '@factory/runtime/host';
import {
  buildAutomationSlug,
  isCompilableWebhookPayloadFilter,
  isLocalAutomation,
  isSetupRunRow,
  normalizeDaemonRunStatus,
  resolveBackendRunStatus,
  resolveRunRowStatus,
} from '@factory/utils/automations';
import { getComputerTemplateId } from '@factory/utils/computers';
import { assertNever } from '@factory/utils/errors';
import { isTimeoutError, withTimeout } from '@factory/utils/function';
import { isOfferedAgentProfileServiceAccount } from '@factory/utils/organization/agentProfiles';

import {
  createAutomation as createCloudAutomation,
  deleteAutomation as deleteCloudAutomation,
  getAutomation as getCloudAutomation,
  isRunAutomationAvailable,
  listAutomationRuns as listCloudAutomationRuns,
  listAutomationWebhookDeliveries as listCloudWebhookDeliveries,
  listAutomations as listCloudAutomations,
  rotateAutomationWebhookSecret as rotateCloudWebhookSecret,
  runAutomation as runCloudAutomation,
  updateAutomation as updateCloudAutomation,
} from '@/api/automation';
import { getComputerById, listComputers } from '@/api/computer';
import { listSandboxEnvironments } from '@/api/sandboxEnvironment';
import {
  resolveServiceAccount,
  serviceAccountLabel,
} from '@/api/serviceAccount';
import { readBackendSession } from '@/api/sessions';
import type { ServiceAccountSummary } from '@/api/types';
import { getDaemonMachineType, isAirgapEnabled } from '@/environment';
import {
  createLocalAutomation,
  deleteLocalAutomation,
  dispatchLocalAutomationRun,
  editLocalAutomation,
  getLocalAutomation,
  getLocalAutomationHistory,
  isOwningDaemonAvailable,
  listLocalAutomations,
} from '@/services/automations/automationActions';
import {
  AUTOMATION_TEMPLATE_PRESETS,
  LOCAL_AUTOMATION_NO_SCHEDULER_NOTE,
  LOCAL_AUTOMATION_NO_SCHEDULER_REMINDER,
  LOCAL_AUTOMATION_SCHEDULER_NOTE,
  SHARED_SESSION_MODEL_IGNORED_NOTE,
} from '@/services/automations/constants';
import { ExistingAutomationLocation } from '@/services/automations/enums';
import {
  applySlackTriggerEvents,
  buildSlackTriggerConfigUpdate,
  listSlackChannelChoices,
  resolveSlackChannels,
  validateSlackChannelPatterns,
} from '@/services/automations/slackTriggerConfig';
import type {
  AutomationTemplateInput,
  AutomationTemplatePreset,
  RecentAutomationRuns,
  SlackChannelChoices,
} from '@/services/automations/types';

import type {
  AutomationTriggerConfig,
  AutomationWebhookCredentials,
  AutomationWebhookDelivery,
} from '@factory/common/api/v0/automations';
import type { Computer } from '@factory/common/api/v0/computers';
import type { SandboxEnvironment } from '@factory/common/api/v0/environments';
import type { AutomationCreationSource } from '@factory/common/automations';
import type { AutomationRunContextTagMetadata } from '@factory/common/session';
import type { AutomationEntry } from '@factory/droid-sdk-core/protocol/daemon';
import type {
  AutomationTrigger,
  SlackAutomationEditFields,
  SlackMessageSourceInput,
  SlackTriggerEventInput,
} from '@factory/droid-sdk-core/protocol/droid';

// Single fork point for automation operations. `executionLocation` selects the
// computer the automation runs on: `local` delegates to the daemon (filesystem
// automations on this machine), `remote` delegates to the v0 cloud API (an
// automation that runs on a registered computer, Factory-managed or
// self-hosted, or on a fresh computer from an execution template). The
// local/remote sub-functions are owned elsewhere and intentionally left
// untouched.

type AutomationExecutionLocation = 'local' | 'remote';

interface CreateAutomationInput extends SandboxEnvironmentTargetAliases {
  executionLocation: AutomationExecutionLocation;
  /** Required unless `templateId` supplies a preset name. */
  name?: string;
  /**
   * Defaults to `schedule`. `webhook`, `slack`, and `automation` (started
   * only by another automation's run ending) are remote-only.
   */
  trigger?: AutomationTrigger;
  /** Required for schedule-triggered automations, unused for the others. */
  schedule?: string;
  /**
   * Cloud automations whose runs start this one. `automation` trigger only;
   * the backend checks ownership, source kind, write access, cycles, and the
   * fan-out cap, and writes the reverse edge onto each source.
   */
  triggeredByAutomationIds?: string[];
  /**
   * Whether runs its sources start receive the source run's outcome and final
   * message. Omitted means on; `false` opts out. Remote only.
   */
  passUpstreamContext?: boolean;
  /** Payload filter for webhook automations; omitted runs every delivery. */
  payloadRegex?: string;
  /** Webhook hourly run limit; omitted uses the backend default. */
  maxRunsPerHour?: number;
  /**
   * Slack channels by name (`#eng-oncall` or `eng-oncall`) or id, resolved
   * against the Slack integration at create time. Slack only.
   */
  slackChannels?: string[];
  /** Wildcard channel-name rules such as `incident-*`. Slack only. */
  slackChannelPatterns?: string[];
  /** Slack events that start a run; supersedes `messageSource`. Slack only. */
  triggerOn?: SlackTriggerEventInput[];
  /** Emoji names an `emoji_reactions` trigger starts a run on. Slack only. */
  reactionEmojis?: string[];
  /** Older form of `triggerOn`; omitted means anyone. Slack only. */
  messageSource?: SlackMessageSourceInput;
  /** Only messages containing one of these trigger a run. Slack only. */
  keywords?: string[];
  /** Messages containing any of these never trigger a run. Slack only. */
  excludedKeywords?: string[];
  /** Senders whose messages never trigger a run. Slack only. */
  excludedAuthors?: string[];
  /** Template preset to apply; see `AUTOMATION_TEMPLATE_PRESETS`. Slack only. */
  templateId?: AutomationTemplateInput;
  status?: 'active' | 'paused';
  /** Required unless `templateId` supplies a preset prompt. */
  prompt?: string;
  description?: string;
  /** Model id for run sessions; omitted means the default model. */
  model?: string;
  /** Reasoning effort for run sessions; omitted means the model default. */
  reasoningEffort?: string;
  visualizationInstruction?: string;
  memoryInstruction?: string;
  computerId?: string;
  /** Resolved to a computerId at create time. Ignored when computerId is set. */
  computerName?: string;
  /** Provisions a fresh Computer from this Factory Environment for every run. */
  environmentId?: string;
  /** Resolved to an environmentId at creation. */
  environmentName?: string;
  /**
   * Service account the automation runs as. Remote only; the run target
   * must be a computer this service account owns or an execution template.
   */
  runAsServiceAccountId?: string;
  /** Resolved to a service account id at create time. */
  runAsServiceAccountName?: string;
  /** Who can see the automation. Remote only; see `resolveVisibility`. */
  privacyLevel?: 'private' | 'organization';
  /** Who can open run sessions. Remote only; see `resolveVisibility`. */
  sessionPrivacy?: 'private' | 'team';
  workstreamId?: string;
  /** Stored on remote automations only, e.g. Software Factory workstream linkage. */
  tags?: string[];
  /** Surface the creation originated from (`cli` for the agent tool). */
  creationSource?: AutomationCreationSource;
  /**
   * Session whose agent ran the create; the server verifies ownership and
   * derives the mission from it. Never a model-visible tool parameter.
   */
  creationSessionId?: string;
  /**
   * Existing session every run is delivered into; resolved by
   * `resolveDeliveryTarget`, which also picks `executionLocation`.
   */
  targetSessionId?: string;
}

// The Slack add/remove lists and event fields come from the tool-input
// schema, which owns that field set; see `SlackAutomationEditFieldsSchema`.
// They apply to remote Slack automations only, and channels are resolved like
// a create's `slackChannels`.
interface EditAutomationInput extends SlackAutomationEditFields {
  executionLocation: AutomationExecutionLocation;
  automationId: string;
  name?: string;
  description?: string;
  schedule?: string;
  /** New webhook payload filter; empty string clears it. Remote only. */
  payloadRegex?: string;
  /** New webhook hourly run limit. Remote only. */
  maxRunsPerHour?: number;
  /** Mints a replacement webhook secret. Remote only. */
  rotateWebhookSecret?: boolean;
  prompt?: string;
  /** New model id for run sessions; empty string clears the pin. */
  model?: string;
  /** New reasoning effort; empty string clears it. Remote only. */
  reasoningEffort?: string;
  status?: 'active' | 'paused';
  computerId?: string;
  /**
   * Full replacement of a chained automation's source set; `[]` clears it.
   * Remote, `automation` trigger only.
   */
  triggeredByAutomationIds?: string[];
  /** Flips the upstream-context switch; omitted leaves it alone. Remote only. */
  passUpstreamContext?: boolean;
  /**
   * Moves a shared-session automation to another session, already resolved
   * from "current" by the caller. Remote only.
   */
  deliverToSessionId?: string;
}

interface CreateAutomationResult {
  automationId: string;
  /** Present for remote when an immediate run was attempted. */
  runNote?: string;
  /** Present when the automation runs as a service account. */
  runAsNote?: string;
  /** Present for remote creates: the visibility the automation was created with. */
  visibilityNote?: string;
  /**
   * Present when the target was resolved from a template name, or when a
   * temporary template computer was swapped for its template.
   */
  targetNote?: string;
  /** Minted once, on webhook creates. The secret is never retrievable later. */
  webhook?: AutomationWebhookCredentials;
  /** Set when the server did not store the requested runs-per-hour limit. */
  maxRunsPerHourNote?: string;
  /** Set when the server did not store the requested upstream-context opt-out. */
  passUpstreamContextNote?: string;
  /** Present for local creates: what runs the schedule on this machine. */
  schedulerNote?: string;
  /** Model-only guidance for a local create that will never run here. */
  schedulerReminder?: string;
}

interface RunAutomationInput {
  automationId?: string;
  /** Resolved to an automationId at call time. */
  automationName?: string;
}

interface RunAutomationResult {
  /** The automation that was started; resolved from the name when given one. */
  automationId: string;
  name: string;
  /**
   * The run's own new session, or, for an automation that delivers into an
   * existing session, that session.
   */
  sessionId: string | null;
  /** The automation is paused; a manual run starts regardless. */
  isPaused: boolean;
  /** A webhook automation started this way runs with no delivery payload. */
  isWebhook: boolean;
  /** Cloud automations that will start when this run ends. */
  nextAutomationIds: string[];
}

interface EditAutomationResult {
  /** Present for remote edits: the trigger of the automation that was edited. */
  triggerType?: AutomationTriggerType;
  /** Minted once, when the edit rotated the webhook secret. */
  webhook?: AutomationWebhookCredentials;
  /**
   * Set when the field updates landed but the rotation that followed failed.
   * The edit is a partial success: the old secret still verifies.
   */
  rotationError?: string;
  /**
   * Set when model or reasoningEffort was dropped because the automation
   * delivers into a shared session, whose own model every run uses.
   */
  modelNote?: string;
  /** Set when the server did not store the requested runs-per-hour limit. */
  maxRunsPerHourNote?: string;
  /** Set when the server did not store the requested upstream-context opt-out. */
  passUpstreamContextNote?: string;
}

/**
 * A backend that predates the per-automation limit strips `maxRunsPerHour`
 * and keeps the default, so the stored value is compared with the request
 * before the change is reported as saved.
 */
function describeUnstoredMaxRunsPerHour(
  automation: Automation,
  requested: number | undefined
): string | undefined {
  if (requested === undefined) return undefined;
  const stored = automation.triggerConfig?.maxRunsPerHour;
  if (stored === requested) return undefined;
  return `The server did not save maxRunsPerHour ${requested}; automation ${automation.id} still allows ${stored ?? AUTOMATION_WEBHOOK_DEFAULT_MAX_RUNS_PER_HOUR} runs per hour. The server likely predates this setting.`;
}

/**
 * A backend that predates the switch strips `passUpstreamContext` from the
 * request, so the requested value is checked against the echoed record
 * before the change is reported as saved. The absent field reads as on: a
 * requested opt-out the echo does not carry was not saved, and a requested
 * re-enable is only known lost when the echo still carries a stored
 * `false` (an older instance behind a rolling deployment keeps the record
 * it cannot read); an echo without the field cannot tell a saved re-enable
 * from a stripped one, and reports nothing.
 */
function describeUnstoredPassUpstreamContext(
  automation: Automation,
  requested: boolean | undefined
): string | undefined {
  if (requested === undefined) {
    return undefined;
  }
  if ((automation.passUpstreamContext !== false) === requested) {
    return undefined;
  }
  return requested
    ? `The server did not save passUpstreamContext: true; runs of automation ${automation.id} that its sources start will still start without the source run's output. The server likely predates this setting; retry once it is upgraded.`
    : `The server did not save passUpstreamContext: false; runs of automation ${automation.id} that its sources start will still receive the source run's output. The server likely predates this setting; retry the opt-out once it is upgraded.`;
}

function composeRemotePrompt(input: {
  prompt: string;
  visualizationInstruction?: string;
  memoryInstruction?: string;
}): string {
  const sections = [input.prompt];
  if (input.visualizationInstruction) {
    sections.push(`## Visualization\n\n${input.visualizationInstruction}`);
  }
  if (input.memoryInstruction) {
    sections.push(`## Memory & Evolution\n\n${input.memoryInstruction}`);
  }
  return sections.join('\n\n');
}

function toAutomationStatus(
  status: 'active' | 'paused'
): AutomationStatus.Active | AutomationStatus.Paused {
  return status === 'active'
    ? AutomationStatus.Active
    : AutomationStatus.Paused;
}

// CI automations share the same v0 endpoints but are configured by a
// repository install, so every fetched/mutated automation is checked to avoid
// the agent listing, reading, editing, or deleting one.
const MANAGEABLE_TRIGGER_TYPES: readonly AutomationTriggerType[] = [
  AutomationTriggerType.Schedule,
  AutomationTriggerType.Webhook,
  AutomationTriggerType.Slack,
  AutomationTriggerType.Automation,
];

function isManageableAutomation(automation: Automation): boolean {
  return MANAGEABLE_TRIGGER_TYPES.includes(automation.triggerType);
}

function isScheduleAutomation(automation: Automation): boolean {
  return automation.triggerType === AutomationTriggerType.Schedule;
}

function isWebhookAutomation(automation: Automation): boolean {
  return automation.triggerType === AutomationTriggerType.Webhook;
}

function isSlackAutomation(automation: Automation): boolean {
  return automation.triggerType === AutomationTriggerType.Slack;
}

/**
 * The backend's create/update rejection, run before the request with the
 * same compiler the receiver matches with. The tool-input preflight only
 * checks that the pattern is a JavaScript regex, so a lookahead or a
 * backreference (what the model writes to require several fields) passes it
 * and would otherwise fail as a 400 after the round trip. An empty filter
 * is the edit form's "clear it" and is not a pattern.
 */
function assertCompilablePayloadRegex(payloadRegex: string | undefined): void {
  if (!payloadRegex) return;
  if (!isCompilableWebhookPayloadFilter(payloadRegex)) {
    throw new MetaError(AUTOMATION_PAYLOAD_REGEX_INVALID_MESSAGE, {
      reason: 'automation_payload_regex_invalid',
    });
  }
}

function assertManageableAutomation(
  automation: Automation | null,
  automationId: string
): asserts automation is Automation {
  if (!automation) {
    throw new MetaError('Automation not found', {
      reason: 'remote_automation_not_found',
      automationId,
    });
  }
  if (!isManageableAutomation(automation)) {
    throw new MetaError(
      'Automation is not a scheduled, webhook, Slack, or automation-triggered automation and cannot be managed here',
      {
        reason: 'remote_automation_not_manageable',
        automationId,
        data: { triggerType: automation.triggerType },
      }
    );
  }
}

function describeComputerCandidate(computer: Computer): string {
  const created = new Date(computer.createdAt).toISOString().slice(0, 10);
  return `${computer.name} (computerId ${computer.id}, status ${computer.status ?? 'unknown'}, provider ${computer.providerType}, created ${created})`;
}

// Names are not unique, so an ambiguous match is surfaced as an error listing
// every candidate's computerId instead of silently picking one; the agent is
// expected to ask the user which computer they meant and retry with its id.
//
// A service-account run is nothing more than a create against a computer the
// service account owns (the daemon connects as the computer's owner), so the
// candidate list comes from that account and an explicit computerId is
// checked against it. Otherwise a mistyped id would silently create an
// automation that runs as the caller, with the wider visibility a
// service-account create defaults to.
async function resolveComputerId(input: {
  computerId?: string;
  computerName?: string;
  runAsServiceAccountId?: string;
}): Promise<string> {
  if (input.computerId && !input.runAsServiceAccountId) {
    return input.computerId;
  }
  if (!input.computerId && !input.computerName) {
    throw new MetaError(
      'computerId or computerName is required for remote automations',
      { reason: 'remote_automation_missing_computer_id' }
    );
  }
  const { computers } = await listComputers(
    input.runAsServiceAccountId
      ? { serviceAccountId: input.runAsServiceAccountId }
      : {}
  );
  if (input.computerId) {
    if (computers.some((computer) => computer.id === input.computerId)) {
      return input.computerId;
    }
    throw new MetaError(
      `Computer ${input.computerId} is not owned by service account ${input.runAsServiceAccountId}. Use computer_list with serviceAccountId to see its computers.`,
      { reason: 'remote_automation_computer_not_owned_by_service_account' }
    );
  }
  // Narrowed above: without computerId, computerName is present.
  const normalizedName = (input.computerName ?? '').trim().toLowerCase();
  const matches = computers.filter(
    (computer) => computer.name.trim().toLowerCase() === normalizedName
  );
  if (matches.length === 1) {
    return matches[0].id;
  }
  if (matches.length === 0) {
    const available =
      computers.map((computer) => computer.name).join(', ') || 'none';
    const scope = input.runAsServiceAccountId
      ? ` owned by service account ${input.runAsServiceAccountId}`
      : '';
    throw new MetaError(
      `No computer named "${input.computerName}"${scope} was found. Available computers: ${available}.`,
      { reason: 'remote_automation_computer_not_found' }
    );
  }
  const candidates = matches.map(describeComputerCandidate).join('; ');
  throw new MetaError(
    `Multiple computers are named "${input.computerName}": ${candidates}. Ask the user which one to use, then retry with that computerId.`,
    {
      reason: 'remote_automation_computer_name_ambiguous',
      data: { matchCount: matches.length },
    }
  );
}

// Picking an agent profile only lends the run the profile's account, as on
// the web, so the result says what does not come with it.
function describeRunAs(runAs: ServiceAccountSummary): string {
  const identity = `Runs as service account ${serviceAccountLabel(runAs)} (${runAs.id}).`;
  return isOfferedAgentProfileServiceAccount(runAs)
    ? `${identity} Runs use this agent profile's account, credentials and connectors, but not its model, instructions or computer.`
    : identity;
}

// Matches a name the way users say it: case- and surrounding-space-insensitive.
function nameMatcher(name: string): (candidate: string) => boolean {
  const normalized = name.trim().toLowerCase();
  return (candidate) => candidate.trim().toLowerCase() === normalized;
}

// Mirrors resolveComputerId: users name templates the way the web shows them,
// and an unknown or ambiguous name fails with the real candidates so the agent
// can retry instead of guessing at ids. A run-as create resolves against the
// Environments the service account can launch (the backend authorizes the
// target against that account, and the web offers the same list), so an
// Environment only the caller owns fails here before the create POST.
async function resolveSandboxEnvironmentByName(
  sandboxEnvironmentName: string,
  runAsServiceAccountId?: string
): Promise<SandboxEnvironment> {
  const sandboxEnvironments = await listSandboxEnvironments(
    runAsServiceAccountId ? { serviceAccountId: runAsServiceAccountId } : {}
  );
  const matches = sandboxEnvironments.filter((sandboxEnvironment) =>
    nameMatcher(sandboxEnvironmentName)(sandboxEnvironment.name)
  );
  if (matches.length === 1) {
    return matches[0];
  }
  if (matches.length === 0) {
    const available =
      sandboxEnvironments
        .map((sandboxEnvironment) => sandboxEnvironment.name)
        .join(', ') || 'none';
    const scope = runAsServiceAccountId
      ? ` available to service account ${runAsServiceAccountId}`
      : '';
    throw new MetaError(
      `No Factory Environment named "${sandboxEnvironmentName}"${scope} was found. Available Factory Environments: ${available}.`,
      { reason: 'remote_automation_execution_template_not_found' }
    );
  }
  const candidates = matches
    .map(
      (sandboxEnvironment) =>
        `${sandboxEnvironment.name} (environmentId ${sandboxEnvironment.id}, scope ${sandboxEnvironment.scope}, status ${sandboxEnvironment.status})`
    )
    .join('; ');
  throw new MetaError(
    `Multiple Factory Environments are named "${sandboxEnvironmentName}": ${candidates}. Ask the user which one to use, then retry with that environmentId.`,
    {
      reason: 'remote_automation_execution_template_name_ambiguous',
      data: { matchCount: matches.length },
    }
  );
}

// Unlisted environment computers back session and automation launches and are
// reclaimed afterwards, so an automation pinned to one (often the computer
// the creating session runs on) breaks once it is gone. Those target their
// Environment instead so every run gets a fresh computer. Listed computers are
// persistent even when built from an Environment, and a run-as computer comes
// from the service account's listed computers, so both keep the computer.
async function resolveExecutionTarget(input: CreateAutomationInput): Promise<{
  target: { computerId: string } | { environmentId: string };
  targetNote?: string;
}> {
  if (input.environmentId) {
    return { target: { environmentId: input.environmentId } };
  }
  if (input.environmentName) {
    const sandboxEnvironment = await resolveSandboxEnvironmentByName(
      input.environmentName,
      input.runAsServiceAccountId
    );
    return {
      target: { environmentId: sandboxEnvironment.id },
      targetNote: `Targets Factory Environment ${sandboxEnvironment.name} (${sandboxEnvironment.id}, scope ${sandboxEnvironment.scope}); each run starts on a fresh computer built from it.`,
    };
  }
  const computerId = await resolveComputerId(input);
  if (input.runAsServiceAccountId) {
    return { target: { computerId } };
  }
  let computer: Computer | null = null;
  try {
    computer = await getComputerById(computerId);
  } catch (error) {
    logWarn('[Automation] Failed to inspect automation target computer', {
      computerId,
      errorName: error instanceof Error ? error.name : typeof error,
      ...(error instanceof FetchError
        ? { statusCode: error.response.status }
        : {}),
    });
  }
  const environmentId = getComputerTemplateId(computer ?? undefined);
  if (!computer || !environmentId || computer.isListed !== false) {
    return { target: { computerId } };
  }
  return {
    target: { environmentId },
    targetNote: `Computer ${computer.name} is a temporary computer provisioned from Factory Environment ${environmentId}, so the automation targets that environment instead and each run starts on a fresh computer.`,
  };
}

interface ResolvedVisibility {
  privacyLevel: AutomationPrivacyLevel;
  sessionPrivacy: SlackAutomationSessionPrivacy;
}

function toAutomationPrivacyLevel(
  level: 'private' | 'organization'
): AutomationPrivacyLevel {
  return level === 'organization'
    ? AutomationPrivacyLevel.Organization
    : AutomationPrivacyLevel.Private;
}

function toSessionPrivacy(
  privacy: 'private' | 'team'
): SlackAutomationSessionPrivacy {
  return privacy === 'team'
    ? SlackAutomationSessionPrivacy.Team
    : SlackAutomationSessionPrivacy.Private;
}

// Same defaults the web composer applies, so a CLI create and a web create
// with the same choices persist the same values: picking a service account
// flips the automation to org-shared with team-visible run sessions (no human
// owner would otherwise see them), sharing the automation makes its runs
// team-visible, and the Incident Response preset opens its runs to the team.
// All are defaults the caller can override, not rules.
type VisibilityInput = Pick<
  CreateAutomationInput,
  | 'runAsServiceAccountId'
  | 'runAsServiceAccountName'
  | 'privacyLevel'
  | 'sessionPrivacy'
  | 'templateId'
>;

// Same unparsed-input caveat: a templateId outside the registry must be a
// clear validation error, not an undefined preset lookup.
function isAutomationTemplateInput(
  templateId: string
): templateId is AutomationTemplateInput {
  return Object.hasOwn(AUTOMATION_TEMPLATE_PRESETS, templateId);
}

function resolveTemplatePreset(
  templateId: string | undefined
): AutomationTemplatePreset | undefined {
  if (templateId === undefined) return undefined;
  const preset = isAutomationTemplateInput(templateId)
    ? AUTOMATION_TEMPLATE_PRESETS[templateId]
    : undefined;
  if (!preset) {
    throw new MetaError(
      `Unknown templateId "${templateId}"; use ListAutomationTemplates to see the available ids`,
      {
        reason: 'remote_automation_unknown_template',
        data: { templateId },
      }
    );
  }
  return preset;
}

function resolveVisibility(input: VisibilityInput): ResolvedVisibility {
  const runsAsServiceAccount = Boolean(
    input.runAsServiceAccountId || input.runAsServiceAccountName
  );
  const privacyLevel =
    input.privacyLevel === undefined
      ? runsAsServiceAccount
        ? AutomationPrivacyLevel.Organization
        : AutomationPrivacyLevel.Private
      : toAutomationPrivacyLevel(input.privacyLevel);
  const sessionPrivacyInput =
    input.sessionPrivacy ??
    resolveTemplatePreset(input.templateId)?.sessionPrivacy;
  const sessionPrivacy =
    sessionPrivacyInput === undefined
      ? runsAsServiceAccount ||
        privacyLevel === AutomationPrivacyLevel.Organization
        ? SlackAutomationSessionPrivacy.Team
        : SlackAutomationSessionPrivacy.Private
      : toSessionPrivacy(sessionPrivacyInput);
  return { privacyLevel, sessionPrivacy };
}

function describeVisibility(visibility: ResolvedVisibility): string {
  const automation =
    visibility.privacyLevel === AutomationPrivacyLevel.Organization
      ? 'shared with the organization'
      : 'private to you';
  const sessions =
    visibility.sessionPrivacy === SlackAutomationSessionPrivacy.Team
      ? 'visible to the team'
      : 'private to you';
  return `Visibility: automation ${automation}; run sessions ${sessions}.`;
}

/**
 * The visibility a create with these inputs will persist, in the same words
 * the tool result uses. Lets the pre-execution confirmation show the user the
 * effective defaults (not just what the model passed) before anything is sent.
 */
export function describeRequestedVisibility(input: VisibilityInput): string {
  return describeVisibility(resolveVisibility(input));
}

/**
 * Slack creates are a single POST, as on the web: runs read the prompt off
 * the doc and are dispatched by the backend per matching message, so there is
 * no setup session, no scaffold, and no immediate run (nothing to run until a
 * message arrives). The body is built to deep-equal the web's
 * `createSlackAutomation` for the same choices.
 */
async function createRemoteSlackAutomation(
  input: CreateAutomationInput
): Promise<CreateAutomationResult> {
  // Slack events are routed by the backend; the local daemon never sees them.
  if (input.executionLocation === 'local') {
    throw new MetaError(
      'Slack automations must be created remotely: retry with executionLocation "remote"',
      { reason: 'local_automation_slack_unsupported' }
    );
  }
  // Migrated orgs route Slack events through automation docs only; for the
  // rest, the legacy listening-channel model is authoritative and a Slack
  // automation doc would never fire. Those orgs configure incident response
  // from the web app's Slack integration settings.
  if (!getFlag(FactoryFeatureFlags.SlackAutomationsMigration)) {
    throw new MetaError(
      "Slack automations are not enabled for this organization yet. Tell the user to configure incident response in the web app under Settings > Integrations > Slack (the channel's auto-run settings) instead.",
      { reason: 'remote_automation_slack_not_enabled' }
    );
  }
  // The schema's Slack rules, re-enforced because tool inputs reach the
  // executor unparsed. Slack runs read `triggerConfig.customPrompt` verbatim,
  // so the folded prompt sections would be accepted and then ignored.
  if (input.visualizationInstruction || input.memoryInstruction) {
    throw new MetaError(
      'visualization_instruction and memory_instruction are only supported when trigger is "schedule" or "webhook"',
      { reason: 'remote_automation_slack_prompt_sections_unsupported' }
    );
  }
  const preset = resolveTemplatePreset(input.templateId);
  const name = input.name ?? preset?.name;
  if (!name) {
    throw new MetaError(
      'name is required unless templateId supplies a preset name',
      { reason: 'remote_automation_missing_name' }
    );
  }
  const prompt = input.prompt ?? preset?.prompt;
  if (!prompt) {
    throw new MetaError(
      'prompt is required unless templateId supplies a preset prompt',
      { reason: 'remote_automation_missing_prompt' }
    );
  }
  // Written explicitly, every message included, as the web composer does. An
  // explicit messageSource replaces the preset's events.
  const triggerEvents = applySlackTriggerEvents(
    {},
    {
      triggerOn:
        input.triggerOn ??
        (input.messageSource === undefined
          ? (preset?.triggerOn ?? ['user_messages', 'bot_messages'])
          : undefined),
      messageSource: input.messageSource,
      addReactionEmojis: input.reactionEmojis,
    }
  );
  const channelReferences = input.slackChannels ?? [];
  const channelPatterns = validateSlackChannelPatterns(
    input.slackChannelPatterns ?? []
  );
  if (channelReferences.length === 0 && channelPatterns.length === 0) {
    throw new MetaError(
      'At least one of slackChannels or slackChannelPatterns is required for Slack automations',
      { reason: 'remote_automation_slack_missing_channels' }
    );
  }
  const runAsField = input.runAsServiceAccountId
    ? 'runAsServiceAccountId'
    : input.runAsServiceAccountName
      ? 'runAsServiceAccountName'
      : undefined;
  // A Slack automation has no default run target: the backend dispatches
  // each run to the automation's computer or Factory Environment, and one
  // saved without either never runs (the backend rejects the create
  // outright). Run-as rides on the same target: a computer the service
  // account owns, or an Environment whose computer is provisioned as the account.
  const usesSandboxEnvironment = Boolean(
    input.environmentId || input.environmentName
  );
  if (!input.computerId && !input.computerName && !usesSandboxEnvironment) {
    throw new MetaError(
      runAsField
        ? `computerId, computerName, environmentId, or environmentName is required when a Slack automation uses ${runAsField}; target one of the service account's computers or a Factory Environment`
        : 'computerId, computerName, environmentId, or environmentName is required for Slack automations; without a run target it never runs',
      { reason: 'remote_automation_slack_missing_run_target' }
    );
  }
  const runAs = runAsField
    ? await resolveServiceAccount({
        serviceAccountId: input.runAsServiceAccountId,
        serviceAccountName: input.runAsServiceAccountName,
      })
    : undefined;
  const channels = await resolveSlackChannels(channelReferences);
  // Names are resolved (computers against the caller's or the service
  // account's) so a typo cannot silently land on nothing; an explicit id is
  // passed through as-is, exactly like the webhook create.
  let target: { computerId: string } | { environmentId: string };
  let targetNote: string | undefined;
  if (input.environmentId) {
    target = { environmentId: input.environmentId };
  } else if (input.environmentName) {
    const environment = await resolveSandboxEnvironmentByName(
      input.environmentName,
      runAs?.id
    );
    target = { environmentId: environment.id };
    targetNote = `Targets Factory Environment ${environment.name} (${environment.id}, scope ${environment.scope}); each run starts on a fresh computer built from it.`;
  } else {
    target = {
      computerId: await resolveComputerId({
        computerId: input.computerId,
        computerName: input.computerName,
        runAsServiceAccountId: runAs?.id,
      }),
    };
  }
  const visibility = resolveVisibility({
    ...input,
    runAsServiceAccountId: runAs?.id,
    runAsServiceAccountName: undefined,
  });
  const body: CreateAutomationRequestInput = {
    id: uuidv4(),
    name,
    ...(input.description ? { description: input.description } : {}),
    // Runs read `triggerConfig.customPrompt`; the top-level copy is what
    // list/read surfaces show, and the web keeps the two identical.
    prompt,
    triggerType: AutomationTriggerType.Slack,
    // `''` is the persisted "no cron" value every non-Schedule trigger stores.
    schedule: '',
    triggerConfig: {
      channels,
      ...(channelPatterns.length > 0 ? { channelPatterns } : {}),
      // Not a caller choice: the Slack runner never reads this flag (every
      // active automation runs on a match), and the web form persists the
      // same constant now that its Action selector is gone.
      autoRun: true,
      customPrompt: prompt,
      sessionPrivacy: visibility.sessionPrivacy,
      ...(input.keywords?.length ? { keywords: input.keywords } : {}),
      ...(input.excludedKeywords?.length
        ? { excludedKeywords: input.excludedKeywords }
        : {}),
      ...(input.excludedAuthors?.length
        ? { excludedAuthors: input.excludedAuthors }
        : {}),
      ...triggerEvents,
      ...(runAs ? { serviceAccountId: runAs.id } : {}),
    },
    model: input.model ?? '',
    ...(input.reasoningEffort
      ? { reasoningEffort: input.reasoningEffort }
      : {}),
    tags: input.tags ?? [],
    ...target,
    privacyLevel: visibility.privacyLevel,
    ...(preset ? { templateId: AutomationTemplateId.IncidentResponse } : {}),
    ...(input.status ? { status: toAutomationStatus(input.status) } : {}),
    ...(input.workstreamId ? { workstreamId: input.workstreamId } : {}),
    ...(input.creationSource ? { creationSource: input.creationSource } : {}),
    ...(input.creationSessionId
      ? { creationSessionId: input.creationSessionId }
      : {}),
    // A Slack automation can be chained after others; the edges land on the
    // sources, as for every type. The upstream-context switch is stored as an
    // opt-out only: absent means on, so a `true` on create is not sent (it
    // would pin a default).
    ...(input.triggeredByAutomationIds
      ? { triggeredByAutomationIds: input.triggeredByAutomationIds }
      : {}),
    ...(input.passUpstreamContext === false
      ? { passUpstreamContext: false }
      : {}),
  };
  const automation = await createCloudAutomation(body);
  const passUpstreamContextNote = describeUnstoredPassUpstreamContext(
    automation,
    input.passUpstreamContext
  );
  return {
    automationId: automation.id,
    visibilityNote: describeVisibility(visibility),
    ...(targetNote ? { targetNote } : {}),
    ...(runAs ? { runAsNote: describeRunAs(runAs) } : {}),
    ...(passUpstreamContextNote ? { passUpstreamContextNote } : {}),
  };
}

// The trigger-agnostic create paths below need a name; the Slack path fills
// one in from its template preset before reaching this type.
type NamedCreateAutomationInput = CreateAutomationInput & { name: string };

async function createRemoteAutomation(
  input: NamedCreateAutomationInput
): Promise<CreateAutomationResult> {
  if (!input.prompt) {
    throw new MetaError('prompt is required for remote automations', {
      reason: 'remote_automation_missing_prompt',
    });
  }
  const isWebhook = input.trigger === 'webhook';
  // A chained automation is started by the backend when a run of one of the
  // automations it is triggered by ends; it has no cadence of its own.
  const isChained = input.trigger === 'automation';
  const isSchedule = !isWebhook && !isChained;
  if (isSchedule && !input.schedule) {
    throw new MetaError('schedule is required for scheduled automations', {
      reason: 'remote_automation_missing_schedule',
    });
  }
  // Any remote automation can be chained after others, a scheduled or webhook
  // one included (the web offers the same picker on every chainable type);
  // the backend applies the run-target rule to the sources it is handed.
  const runAsField = input.runAsServiceAccountId
    ? 'runAsServiceAccountId'
    : input.runAsServiceAccountName
      ? 'runAsServiceAccountName'
      : undefined;
  // Resolved before the computer lookup so a bad account reference fails with
  // the list of real accounts, and so the rest of the create (computer
  // ownership, visibility defaults) sees one canonical id.
  const runAs = runAsField
    ? await resolveServiceAccount({
        serviceAccountId: input.runAsServiceAccountId,
        serviceAccountName: input.runAsServiceAccountName,
      })
    : undefined;
  const resolvedInput: CreateAutomationInput = {
    ...input,
    runAsServiceAccountId: runAs?.id,
    runAsServiceAccountName: undefined,
  };
  // A shared-session automation runs wherever its session lives; the
  // backend derives the computer from the session.
  const { target: executionTarget, targetNote } = input.targetSessionId
    ? { target: {}, targetNote: undefined }
    : await resolveExecutionTarget(resolvedInput);
  const visibility = resolveVisibility(resolvedInput);
  const runAsNote = runAs ? describeRunAs(runAs) : undefined;
  // The pre-default input type, as the web's register mutation uses, so the
  // two surfaces build the same body shape (blank description omitted).
  const body: CreateAutomationRequestInput = {
    id: uuidv4(),
    name: input.name,
    // Omitted when blank, as the web does; the request schema defaults it.
    ...(input.description ? { description: input.description } : {}),
    prompt: composeRemotePrompt({
      prompt: input.prompt,
      visualizationInstruction: input.visualizationInstruction,
      memoryInstruction: input.memoryInstruction,
    }),
    triggerType: isWebhook
      ? AutomationTriggerType.Webhook
      : isChained
        ? AutomationTriggerType.Automation
        : AutomationTriggerType.Schedule,
    // `''` is the persisted "no cron" value every non-Schedule trigger stores.
    schedule: isSchedule ? (input.schedule ?? '') : '',
    // Run-session privacy is written explicitly on every create, private
    // included, as the web does: the doc copy is the only one that survives
    // for environment-backed and webhook automations (nothing scaffolds or
    // syncs those), so an omitted key and an explicit "private" would
    // otherwise persist differently depending on which surface created it.
    triggerConfig: {
      ...(isWebhook && input.payloadRegex
        ? { payloadRegex: input.payloadRegex }
        : {}),
      ...(isWebhook && input.maxRunsPerHour !== undefined
        ? { maxRunsPerHour: input.maxRunsPerHour }
        : {}),
      sessionPrivacy: visibility.sessionPrivacy,
      // The run-as stamp: the backend validates it against the target (a
      // computer the account owns, or a template it can launch) and
      // template-backed runs read it to provision their fresh computer as
      // the account. A computer-targeted run executes as the computer's
      // owner either way.
      ...(runAs ? { serviceAccountId: runAs.id } : {}),
    },
    model: input.model ?? '',
    ...(input.reasoningEffort
      ? { reasoningEffort: input.reasoningEffort }
      : {}),
    privacyLevel: visibility.privacyLevel,
    tags: input.tags ?? [],
    ...(input.targetSessionId
      ? { targetSessionId: input.targetSessionId }
      : executionTarget),
    ...(input.workstreamId ? { workstreamId: input.workstreamId } : {}),
    ...(input.status ? { status: toAutomationStatus(input.status) } : {}),
    ...(input.creationSource ? { creationSource: input.creationSource } : {}),
    ...(input.creationSessionId
      ? { creationSessionId: input.creationSessionId }
      : {}),
    ...(input.triggeredByAutomationIds
      ? { triggeredByAutomationIds: input.triggeredByAutomationIds }
      : {}),
    // Opt-out only, as on the Slack create: absent means on.
    ...(input.passUpstreamContext === false
      ? { passUpstreamContext: false }
      : {}),
  };
  const automation = await createCloudAutomation(body);
  const visibilityNote = describeVisibility(visibility);
  const passUpstreamContextNote = describeUnstoredPassUpstreamContext(
    automation,
    input.passUpstreamContext
  );
  // A webhook automation has nothing to run until a delivery arrives: an
  // immediate run would execute the prompt with no payload behind it.
  const notes = {
    visibilityNote,
    ...(runAsNote ? { runAsNote } : {}),
    ...(targetNote ? { targetNote } : {}),
    ...(passUpstreamContextNote ? { passUpstreamContextNote } : {}),
  };
  if (isWebhook) {
    const maxRunsPerHourNote = describeUnstoredMaxRunsPerHour(
      automation,
      input.maxRunsPerHour
    );
    return {
      automationId: automation.id,
      ...notes,
      ...(maxRunsPerHourNote ? { maxRunsPerHourNote } : {}),
      ...(automation.webhook ? { webhook: automation.webhook } : {}),
    };
  }
  // A chained automation exists to run after another one; starting it now
  // would run the follow-up step before anything it follows.
  if (isChained || input.status === 'paused') {
    return { automationId: automation.id, ...notes };
  }
  // An immediate run would post into the target session, often the very
  // session creating the automation, before its first scheduled tick.
  if (input.targetSessionId) {
    return {
      automationId: automation.id,
      runNote: `Runs are delivered into session ${input.targetSessionId}, starting at the next scheduled time.`,
      ...notes,
    };
  }
  let runNote: string;
  try {
    const run = await runCloudAutomation(automation.id);
    runNote = run.sessionId
      ? `First run started (session ${run.sessionId}).`
      : 'First run started.';
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    runNote = `Created, but the immediate run could not be started: ${message}`;
  }
  return { automationId: automation.id, runNote, ...notes };
}

async function createLocalAutomationEntry(
  input: NamedCreateAutomationInput
): Promise<CreateAutomationResult> {
  // The local daemon runs cron ticks only; there is no local receiver a
  // webhook delivery could reach.
  if (input.trigger === 'webhook') {
    throw new MetaError('Webhook automations must be created remotely', {
      reason: 'local_automation_webhook_unsupported',
    });
  }
  // Likewise no local run-end hook exists to start a chained automation, and
  // the daemon store has no field for its sources.
  if (input.trigger === 'automation') {
    throw new MetaError(
      'Automation-triggered automations must be created remotely',
      { reason: 'local_automation_chain_unsupported' }
    );
  }
  if (input.triggeredByAutomationIds !== undefined) {
    throw new MetaError(
      'triggeredByAutomationIds is only supported when executionLocation is "remote"',
      { reason: 'local_automation_triggered_by_unsupported' }
    );
  }
  if (input.passUpstreamContext !== undefined) {
    throw new MetaError(
      'passUpstreamContext is only supported when executionLocation is "remote"',
      { reason: 'local_automation_upstream_context_unsupported' }
    );
  }
  if (!input.schedule) {
    throw new MetaError('schedule is required for local automations', {
      reason: 'local_automation_missing_schedule',
    });
  }
  // Only the Slack preset can stand in for a prompt, and it never reaches
  // here; without this check the daemon would store an automation with no
  // instructions at all.
  if (!input.prompt) {
    throw new MetaError('prompt is required for local automations', {
      reason: 'local_automation_missing_prompt',
    });
  }
  // The local daemon runs as the current user, and its record visibility is
  // owned by the file/sync path rather than this create; dropping these
  // silently would create an automation with a different identity or
  // audience than the caller asked for.
  if (input.runAsServiceAccountId || input.runAsServiceAccountName) {
    throw new MetaError(
      'runAsServiceAccountId and runAsServiceAccountName are only supported when executionLocation is "remote"',
      { reason: 'local_automation_run_as_unsupported' }
    );
  }
  if (input.privacyLevel !== undefined || input.sessionPrivacy !== undefined) {
    throw new MetaError(
      'privacyLevel and sessionPrivacy are only supported when executionLocation is "remote"',
      { reason: 'local_automation_visibility_unsupported' }
    );
  }
  const id = buildAutomationSlug(input.name);
  await createLocalAutomation({
    id,
    name: input.name,
    schedule: input.schedule,
    instructions: input.prompt,
    ...(input.visualizationInstruction
      ? { visualDescription: input.visualizationInstruction }
      : {}),
    ...(input.memoryInstruction
      ? { memoryStrategy: input.memoryInstruction }
      : {}),
    ...(input.model ? { model: input.model } : {}),
    ...(input.reasoningEffort
      ? { reasoningEffort: input.reasoningEffort }
      : {}),
    ...(input.status === 'paused' ? { paused: true } : {}),
    ...(input.workstreamId ? { workstreamId: input.workstreamId } : {}),
    ...(input.creationSource ? { creationSource: input.creationSource } : {}),
    ...(input.creationSessionId
      ? { creationSessionId: input.creationSessionId }
      : {}),
    ...(input.targetSessionId
      ? { targetSessionId: input.targetSessionId }
      : {}),
  });
  const scheduler = runsLocalAutomationSchedules(getDaemonMachineType())
    ? { schedulerNote: LOCAL_AUTOMATION_SCHEDULER_NOTE }
    : {
        schedulerNote: LOCAL_AUTOMATION_NO_SCHEDULER_NOTE,
        schedulerReminder: LOCAL_AUTOMATION_NO_SCHEDULER_REMINDER,
      };
  return input.targetSessionId
    ? {
        automationId: id,
        runNote: `Runs are delivered into session ${input.targetSessionId}.`,
        ...scheduler,
      }
    : { automationId: id, ...scheduler };
}

// Fields that only mean something on a Slack trigger. Checked as a set so a
// non-Slack create is rejected on the first stray one instead of persisting
// an automation that ignores it.
const SLACK_ONLY_CREATE_FIELDS = [
  'slackChannels',
  'slackChannelPatterns',
  'triggerOn',
  'reactionEmojis',
  'messageSource',
  'keywords',
  'excludedKeywords',
  'excludedAuthors',
  'templateId',
] as const satisfies readonly (keyof CreateAutomationInput)[];

// Remote-only, and a template cannot be paired with another target: resolving
// one and dropping the rest would create an automation that runs somewhere the
// caller did not ask for.
const REMOTE_TARGET_CREATE_FIELDS = [
  'computerId',
  'computerName',
  'environmentId',
  'environmentName',
] as const satisfies readonly (keyof CreateAutomationInput)[];

/**
 * Fields that place or run an automation somewhere other than its target
 * session. A shared-session automation runs where that session lives, as the
 * session's owner, so honoring any of these would create a different
 * automation than the one requested.
 */
const SESSION_TARGET_CONFLICTING_CREATE_FIELDS = [
  ...REMOTE_TARGET_CREATE_FIELDS,
  'executionTemplateId',
  'executionTemplateName',
  'runAsServiceAccountId',
  'runAsServiceAccountName',
] as const satisfies readonly (keyof CreateAutomationInput)[];

/**
 * Tool inputs reach executors unparsed, so the schema's session-target rules
 * are re-enforced here, before the target session is looked up.
 */
export function assertSessionTargetCompatible(
  input: Pick<
    CreateAutomationInput,
    'trigger' | (typeof SESSION_TARGET_CONFLICTING_CREATE_FIELDS)[number]
  >
): void {
  if (input.trigger === 'slack') {
    throw new MetaError(
      'deliverToSessionId is not supported when trigger is "slack"',
      { reason: 'automation_target_session_slack_unsupported' }
    );
  }
  const conflictingField = SESSION_TARGET_CONFLICTING_CREATE_FIELDS.find(
    (field) => input[field] !== undefined
  );
  if (conflictingField) {
    throw new MetaError(
      `${conflictingField} cannot be combined with deliverToSessionId: runs are delivered into that session, on its machine and as its owner`,
      {
        reason: 'automation_target_session_conflicting_target',
        data: { field: conflictingField },
      }
    );
  }
}

/**
 * The session id a `deliverToSessionId` reference names: "current" is the
 * calling session. Trimmed here because tool inputs reach executors without
 * the schema's trim.
 */
export function resolveSessionReference(
  reference: string,
  currentSessionId: string
): string {
  const trimmed = reference.trim();
  return trimmed === CURRENT_SESSION_REFERENCE ? currentSessionId : trimmed;
}

/** Where a shared-session automation runs, derived from its target session. */
interface DeliveryTarget {
  executionLocation: AutomationExecutionLocation;
  targetSessionId: string;
}

/**
 * Resolves `deliverToSessionId` to a session id and the location that owns
 * its runs: a session on a computer (Factory or BYOM) is delivered by the
 * backend (a remote automation), and a plain local session on this host by
 * the local daemon. The backend re-validates the session either way.
 */
export async function resolveDeliveryTarget({
  deliverToSessionId,
  currentSessionId,
}: {
  deliverToSessionId: string;
  currentSessionId: string;
}): Promise<DeliveryTarget> {
  const targetSessionId = resolveSessionReference(
    deliverToSessionId,
    currentSessionId
  );
  // Under airgap every session is on this machine and no backend knows them.
  if (isAirgapEnabled()) {
    return { targetSessionId, executionLocation: 'local' };
  }
  // Looked up even for the calling session: process env cannot tell a BYOM
  // computer session (no remoteMachineId) from a plain local one, and writing
  // a local scaffold for a computer session would double-deliver its runs.
  const session = await readBackendSession(targetSessionId);
  if (!session) {
    throw new MetaError(`Session ${targetSessionId} was not found.`, {
      reason: 'automation_target_session_not_found',
    });
  }
  if (
    session.machineConnectionType === MachineConnectionType.Computer ||
    session.computerId
  ) {
    return { targetSessionId, executionLocation: 'remote' };
  }
  const { hostId } = await getHostIdentityService().getHostIdentity();
  if (session.hostId && session.hostId === hostId) {
    return { targetSessionId, executionLocation: 'local' };
  }
  throw new MetaError(
    `Session ${targetSessionId} runs on another local machine. Create the automation from that machine, where its daemon can deliver the runs.`,
    { reason: 'automation_target_session_on_other_host' }
  );
}

export async function createAutomation(
  rawInput: CreateAutomationInput
): Promise<CreateAutomationResult> {
  const input = normalizeSandboxEnvironmentTarget(rawInput);
  // The schema's trigger rules are re-enforced here for callers that reach
  // the service without the tool-input preflight. Each field belongs to
  // exactly one trigger, and dropping the other one silently would create an
  // automation that runs on traffic the caller meant to exclude, or on no
  // cadence at all.
  const trigger = input.trigger ?? 'schedule';
  if (trigger !== 'webhook' && input.payloadRegex !== undefined) {
    throw new MetaError(
      'payloadRegex is only supported when trigger is "webhook"',
      { reason: 'automation_payload_regex_requires_webhook' }
    );
  }
  assertCompilablePayloadRegex(input.payloadRegex);
  if (trigger !== 'webhook' && input.maxRunsPerHour !== undefined) {
    throw new MetaError(
      'maxRunsPerHour is only supported when trigger is "webhook"',
      { reason: 'automation_max_runs_per_hour_requires_webhook' }
    );
  }
  if (trigger !== 'schedule' && input.schedule !== undefined) {
    throw new MetaError(
      'schedule is only supported when trigger is "schedule"',
      { reason: 'automation_schedule_requires_schedule_trigger' }
    );
  }
  if (trigger !== 'slack') {
    const strayField = SLACK_ONLY_CREATE_FIELDS.find(
      (field) => input[field] !== undefined
    );
    if (strayField) {
      throw new MetaError(
        `${strayField} is only supported when trigger is "slack"`,
        {
          reason: 'automation_slack_field_requires_slack_trigger',
          data: { field: strayField },
        }
      );
    }
  }
  const targetFields = REMOTE_TARGET_CREATE_FIELDS.filter(
    (field) => input[field] !== undefined
  );
  if (input.executionLocation === 'local' && targetFields.length > 0) {
    throw new MetaError(
      `${targetFields[0]} is only supported when executionLocation is "remote"`,
      {
        reason: 'local_automation_remote_target_unsupported',
        data: { field: targetFields[0] },
      }
    );
  }
  // computerId alongside computerName keeps its long-standing meaning
  // (computerId wins); any pairing with a template has no single answer.
  if (
    targetFields.length > 1 &&
    targetFields.some(
      (field) => field === 'environmentId' || field === 'environmentName'
    )
  ) {
    throw new MetaError(
      `${targetFields.join(' and ')} cannot be combined; provide exactly one of ${REMOTE_TARGET_CREATE_FIELDS.join(', ')}`,
      {
        reason: 'remote_automation_conflicting_targets',
        data: { fields: targetFields },
      }
    );
  }
  if (input.targetSessionId !== undefined) {
    assertSessionTargetCompatible(input);
  }
  if (trigger === 'slack') {
    return await createRemoteSlackAutomation(input);
  }
  if (!input.name) {
    throw new MetaError('name is required', {
      reason: 'automation_missing_name',
    });
  }
  const named: NamedCreateAutomationInput = { ...input, name: input.name };
  if (input.executionLocation === 'remote') {
    return await createRemoteAutomation(named);
  }
  return await createLocalAutomationEntry(named);
}

// list/read return a discriminated result so callers narrow the local
// (AutomationEntry) vs remote (Automation) shape on `location` without casts.
type ListAutomationsResult =
  | { location: 'local'; automations: AutomationEntry[] }
  | { location: 'remote'; automations: Automation[] };

type ReadAutomationResult =
  | { location: 'local'; automation: AutomationEntry | null }
  | { location: 'remote'; automation: Automation | null };

export async function listAutomations(
  executionLocation: AutomationExecutionLocation
): Promise<ListAutomationsResult> {
  if (executionLocation === 'remote') {
    const { automations } = await listCloudAutomations();
    return {
      location: 'remote',
      automations: automations.filter(isManageableAutomation),
    };
  }
  return { location: 'local', automations: await listLocalAutomations() };
}

type ChainSourcesResult =
  /** The caller owns `automation`, so their list covers every source. */
  | { coverage: 'complete'; sources: Automation[] }
  /**
   * The caller reads `automation` through org sharing. The list endpoint
   * is scoped to the caller's own automations, so the owner's sources are
   * invisible and "none" would be a false claim.
   */
  | { coverage: 'other_owner' };

/**
 * The cloud automations whose `nextAutomationIds` name `automation`: the
 * sources a chained automation was authored with, persisted only as that
 * reverse index, which no endpoint serves directly. Reads the raw list rather
 * than the manageable-filtered one so a source the caller cannot manage from
 * the CLI still shows up; hiding it would hide a real edge.
 *
 * Coverage is decided by whether `automation` itself appears in the caller's
 * list: the list is owner-scoped, so its presence proves the caller owns the
 * target and therefore every same-owner source is in the same list.
 */
export async function findChainSources(
  automation: Automation
): Promise<ChainSourcesResult> {
  const { automations } = await listCloudAutomations();
  if (!automations.some((candidate) => candidate.id === automation.id)) {
    return { coverage: 'other_owner' };
  }
  return {
    coverage: 'complete',
    sources: automations.filter(
      (candidate) =>
        candidate.id !== automation.id &&
        candidate.nextAutomationIds.includes(automation.id)
    ),
  };
}

export async function readAutomation(
  executionLocation: AutomationExecutionLocation,
  automationId: string
): Promise<ReadAutomationResult> {
  if (executionLocation === 'remote') {
    const automation = await getCloudAutomation(automationId);
    return {
      location: 'remote',
      automation:
        automation && isManageableAutomation(automation) ? automation : null,
    };
  }
  return {
    location: 'local',
    automation: await getLocalAutomation(automationId),
  };
}

/**
 * A `triggerConfig` patch replaces the whole stored object, so the existing
 * config is carried over and only the requested webhook fields are changed.
 * An empty `payloadRegex` drops the key, which is how the filter is cleared.
 *
 * Read-then-write, so a config change made between the read and the patch is
 * overwritten. The web client edits the same field the same way; the backend
 * offers no per-key patch to do better.
 */
function buildTriggerConfigUpdate(
  existing: Automation,
  changes: Pick<EditAutomationInput, 'payloadRegex' | 'maxRunsPerHour'>
): AutomationTriggerConfig {
  const { payloadRegex: current, ...rest } = existing.triggerConfig ?? {};
  const payloadRegex = changes.payloadRegex ?? current;
  return {
    ...rest,
    ...(payloadRegex ? { payloadRegex } : {}),
    ...(changes.maxRunsPerHour !== undefined
      ? { maxRunsPerHour: changes.maxRunsPerHour }
      : {}),
  };
}

/**
 * The request-only rules that live in the shared schema's `superRefine` (at
 * least one field, add/remove contradictions, one trigger type per call,
 * remote-only fields) are enforced by running that same schema once rather
 * than re-implementing them. The tool-input preflight already runs it on
 * model calls; this covers callers that reach the service directly.
 */
function assertEditInputValid(input: EditAutomationInput): void {
  const parsed = AutomationEditToolInputSchema.safeParse(input);
  if (parsed.success) return;
  const issues = parsed.error.issues.map((issue) => issue.message);
  throw new MetaError(issues.join(' '), {
    reason: 'remote_automation_edit_invalid_input',
    automationId: input.automationId,
    data: { issueCount: issues.length },
  });
}

/**
 * `chooseSlackChannels: true` on CreateAutomation: the channels a Slack
 * automation can trigger on, for the picker or the returned list. The create
 * schema owns the choice rules (Slack trigger, remote, no field that
 * describes an automation), and the tool-input preflight runs it on every
 * dispatch path before the executor gets here.
 */
export async function listSlackChannelsForCreate(): Promise<SlackChannelChoices> {
  return {
    ...(await listSlackChannelChoices()),
    configuredChannelIds: new Set(),
  };
}

/**
 * `chooseSlackChannels: true` on EditAutomation: the same choices, with the
 * ones the automation already triggers on marked (and preselected in the
 * picker). The edit schema owns the choice rules (no update field alongside
 * it), and the tool-input preflight runs it before the executor gets here;
 * the automation is read so a non-Slack target is refused like any other
 * Slack edit field on it.
 */
export async function listSlackChannelsForEdit(
  input: Pick<EditAutomationInput, 'executionLocation' | 'automationId'>
): Promise<SlackChannelChoices> {
  if (input.executionLocation !== 'remote') {
    throw new MetaError(
      'chooseSlackChannels is only supported when executionLocation is "remote".',
      {
        reason: 'remote_automation_edit_invalid_input',
        automationId: input.automationId,
      }
    );
  }
  const existing = await getCloudAutomation(input.automationId);
  assertManageableAutomation(existing, input.automationId);
  if (!isSlackAutomation(existing)) {
    throw new MetaError(
      'chooseSlackChannels is only supported on Slack automations',
      {
        reason: 'remote_automation_not_slack',
        automationId: input.automationId,
        state: existing.triggerType,
      }
    );
  }
  return {
    ...(await listSlackChannelChoices()),
    configuredChannelIds: new Set(
      (existing.triggerConfig?.channels ?? []).map(
        (channel) => channel.channelId
      )
    ),
  };
}

export async function editAutomation(
  input: EditAutomationInput
): Promise<EditAutomationResult> {
  assertEditInputValid(input);
  assertCompilablePayloadRegex(input.payloadRegex);
  const slackEditFields = requestedSlackEditFields(input);
  const webhookEditField = requestedWebhookEditField(input);
  if (input.executionLocation === 'remote') {
    const updates: UpdateAutomationRequest = {
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.description !== undefined
        ? { description: input.description }
        : {}),
      ...(input.schedule !== undefined ? { schedule: input.schedule } : {}),
      ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.reasoningEffort !== undefined
        ? { reasoningEffort: input.reasoningEffort }
        : {}),
      ...(input.status !== undefined
        ? { status: toAutomationStatus(input.status) }
        : {}),
      ...(input.computerId !== undefined
        ? { computerId: input.computerId }
        : {}),
      ...(input.triggeredByAutomationIds !== undefined
        ? { triggeredByAutomationIds: input.triggeredByAutomationIds }
        : {}),
      ...(input.passUpstreamContext !== undefined
        ? { passUpstreamContext: input.passUpstreamContext }
        : {}),
      ...(input.deliverToSessionId !== undefined
        ? { targetSessionId: input.deliverToSessionId }
        : {}),
    };
    const existing = await getCloudAutomation(input.automationId);
    // Every manageable type (schedule, webhook, Slack, chained) can be chained
    // after other automations; CI, the one type that cannot, is refused here
    // as unmanageable. The backend applies the run-target rule to the write.
    assertManageableAutomation(existing, input.automationId);
    const ignoresModel =
      Boolean(existing.targetSessionId) &&
      (updates.model !== undefined || updates.reasoningEffort !== undefined);
    if (ignoresModel) {
      delete updates.model;
      delete updates.reasoningEffort;
    }
    // Each trigger-specific field is checked against the automation's actual
    // trigger, since the backend would store the stray value and the tool
    // would report an update that changes nothing about when it runs.
    if (slackEditFields.length > 0 && !isSlackAutomation(existing)) {
      throw new MetaError(
        `${slackEditFields.join(', ')} ${slackEditFields.length > 1 ? 'are' : 'is'} only supported on Slack automations`,
        {
          reason: 'remote_automation_not_slack',
          automationId: input.automationId,
          data: { triggerType: existing.triggerType },
        }
      );
    }
    if (webhookEditField && !isWebhookAutomation(existing)) {
      throw new MetaError(
        `${webhookEditField} is only supported on webhook automations`,
        {
          reason: 'remote_automation_not_webhook',
          automationId: input.automationId,
          data: { triggerType: existing.triggerType, field: webhookEditField },
        }
      );
    }
    // Webhook and Slack automations have no cadence. The backend stores the
    // cron anyway and their dispatch ignores it.
    if (input.schedule !== undefined && !isScheduleAutomation(existing)) {
      throw new MetaError(
        'schedule is only supported on schedule-triggered automations',
        {
          reason: 'remote_automation_schedule_requires_schedule_trigger',
          automationId: input.automationId,
          data: { triggerType: existing.triggerType },
        }
      );
    }
    if (
      input.payloadRegex !== undefined ||
      input.maxRunsPerHour !== undefined
    ) {
      updates.triggerConfig = buildTriggerConfigUpdate(existing, input);
    }
    if (
      isSlackAutomation(existing) &&
      (slackEditFields.length > 0 || input.prompt !== undefined)
    ) {
      updates.triggerConfig = await buildSlackTriggerConfigUpdate(
        existing,
        input
      );
    }
    // A service-account automation runs as its computer's owner, and the
    // backend only checks that ownership at create time; moving it to a
    // computer the account does not own would silently change who it runs as.
    const serviceAccountId = existing.triggerConfig?.serviceAccountId;
    if (input.computerId !== undefined && serviceAccountId) {
      await resolveComputerId({
        computerId: input.computerId,
        runAsServiceAccountId: serviceAccountId,
      });
    }
    const result: EditAutomationResult = {
      triggerType: existing.triggerType,
      ...(ignoresModel ? { modelNote: SHARED_SESSION_MODEL_IGNORED_NOTE } : {}),
    };
    const updatedFields = Object.keys(updates).length > 0;
    if (updatedFields) {
      const updated = await updateCloudAutomation(input.automationId, updates);
      const maxRunsPerHourNote = describeUnstoredMaxRunsPerHour(
        updated,
        input.maxRunsPerHour
      );
      if (maxRunsPerHourNote) {
        result.maxRunsPerHourNote = maxRunsPerHourNote;
      }
      const passUpstreamContextNote = describeUnstoredPassUpstreamContext(
        updated,
        input.passUpstreamContext
      );
      if (passUpstreamContextNote) {
        result.passUpstreamContextNote = passUpstreamContextNote;
      }
    }
    // Rotation runs last: a failed field update must not have already
    // invalidated a secret the caller is still relying on.
    if (input.rotateWebhookSecret) {
      try {
        return {
          ...result,
          webhook: await rotateCloudWebhookSecret(input.automationId),
        };
      } catch (error) {
        // Field updates are already durable at this point. Failing the whole
        // edit would tell the caller to retry changes that already landed.
        if (!updatedFields) {
          throw error;
        }
        // A FetchError's message is the response body, which can be empty.
        const message = error instanceof Error ? error.message : String(error);
        return { ...result, rotationError: message || 'unknown error' };
      }
    }
    return result;
  }
  // These fields are remote-only, and the local edit below would ignore them
  // and report success after changing nothing.
  if (webhookEditField) {
    throw new MetaError(
      `${webhookEditField} is only supported on remote webhook automations`,
      {
        reason: 'local_automation_webhook_fields_unsupported',
        automationId: input.automationId,
        data: { field: webhookEditField },
      }
    );
  }
  const ignoresModel =
    input.model !== undefined &&
    Boolean((await getLocalAutomation(input.automationId))?.targetSessionId);
  await editLocalAutomation({
    id: input.automationId,
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.prompt !== undefined ? { prompt: input.prompt } : {}),
    ...(input.model !== undefined && !ignoresModel
      ? { model: input.model }
      : {}),
    ...(input.schedule !== undefined ? { schedule: input.schedule } : {}),
    ...(input.status !== undefined ? { status: input.status } : {}),
  });
  return ignoresModel ? { modelNote: SHARED_SESSION_MODEL_IGNORED_NOTE } : {};
}

export async function deleteAutomation(
  executionLocation: AutomationExecutionLocation,
  automationId: string
): Promise<void> {
  if (executionLocation === 'remote') {
    const existing = await getCloudAutomation(automationId);
    assertManageableAutomation(existing, automationId);
    await deleteCloudAutomation(automationId);
    return;
  }
  await deleteLocalAutomation(automationId);
}

/**
 * One automation as a run target. A local automation the daemon has synced
 * appears twice, as its cloud record and as the files on this machine; both
 * views are kept because each answers something the other cannot: the cloud
 * record carries the trigger type and the computer, the local entry proves
 * this session's daemon hosts the run.
 */
interface RunTarget {
  cloud: Automation | null;
  local: AutomationEntry | null;
}

function describeRunTargetCandidate({ cloud, local }: RunTarget): string {
  if (!cloud) {
    // Narrowed by construction: a candidate has at least one view.
    const entry = local!;
    return `${entry.name} (automationId ${entry.id}, schedule, ${entry.status}, this machine)`;
  }
  const target = cloud.executionTemplateId
    ? `Factory Environment ${cloud.executionTemplateId}`
    : cloud.computerId
      ? `computer ${cloud.computerName ?? cloud.computerId}`
      : 'local machine';
  return `${cloud.name} (automationId ${cloud.id}, ${cloud.triggerType}, ${cloud.status}, ${target})`;
}

/**
 * The automations hosted by this session's daemon. Best effort: the cloud
 * list is the authority on what exists, and a daemon that cannot be listed
 * (no daemon core yet, IPC hiccup) must not turn a runnable cloud target into
 * a failure, so the local view degrades to "nothing hosted here".
 */
export async function listHostedAutomations(): Promise<AutomationEntry[]> {
  try {
    return await listLocalAutomations();
  } catch (error) {
    logWarn('[Automation] Could not list local automations', {
      cause: error,
    });
    return [];
  }
}

/** The local entry that is the same automation as `cloud`, if it lives here. */
export function findHostedTwin(
  cloud: Automation,
  hosted: AutomationEntry[]
): AutomationEntry | null {
  return hosted.find((entry) => entry.uuid === cloud.id) ?? null;
}

/**
 * Whether `run` is a run of the target. A run's tag names its automation by
 * directory slug when this machine's daemon started it and by cloud id when
 * the backend did, with the cloud id beside the slug once one is known. When
 * the run and the target both carry a cloud id, that id alone decides: a
 * slug outlives the automation it named, and a replacement created under it
 * while a run of the deleted one is still alive is another automation.
 */
function isRunOfTarget(
  run: AutomationRunContextTagMetadata,
  { cloud, local }: RunTarget
): boolean {
  const targetUuid = cloud?.id ?? local?.uuid;
  if (run.automationUuid !== undefined && targetUuid !== undefined) {
    return run.automationUuid === targetUuid;
  }
  return [cloud?.id, local?.id, local?.uuid].includes(run.automationId);
}

/**
 * The run target named by the call: the automation with that id (a cloud id,
 * or the slug of one hosted here), or the one automation whose name matches
 * across the cloud list and this machine's. Names are not unique, so an
 * ambiguous match lists every candidate's id instead of picking one; the
 * agent is expected to ask the user which they meant and retry with that id.
 * The name is matched against every cloud automation the caller can see, CI
 * ones included, so a match that cannot be started on demand gets the
 * refusal naming why rather than "not found".
 */
async function findRunTarget(
  input: RunAutomationInput
): Promise<RunTarget | null> {
  const parsed = AutomationRunToolInputSchema.safeParse(input);
  if (!parsed.success) {
    throw new MetaError(
      parsed.error.issues.map((issue) => issue.message).join(' '),
      {
        reason: 'remote_automation_run_invalid_input',
        data: { issueCount: parsed.error.issues.length },
      }
    );
  }
  const hosted = await listHostedAutomations();
  if (parsed.data.automationId !== undefined) {
    const automationId = parsed.data.automationId;
    // The cloud knows a hosted automation by the uuid the daemon stamped at
    // sync time, so one named by its slug is looked up under that uuid.
    const hostedMatch =
      hosted.find(
        (entry) => entry.id === automationId || entry.uuid === automationId
      ) ?? null;
    const cloud = await getCloudAutomation(hostedMatch?.uuid ?? automationId);
    const local = cloud ? findHostedTwin(cloud, hosted) : hostedMatch;
    return cloud || local ? { cloud, local } : null;
  }
  // Narrowed by the schema: without automationId, automationName is present.
  const automationName = parsed.data.automationName ?? '';
  const matchesName = nameMatcher(automationName);
  const { automations } = await listCloudAutomations();
  const candidates: RunTarget[] = automations
    .filter((automation) => matchesName(automation.name))
    .map((cloud) => ({ cloud, local: findHostedTwin(cloud, hosted) }));
  // A hosted automation the cloud already lists under its uuid is the same
  // target as that record, whatever either side currently calls it.
  for (const entry of hosted.filter((candidate) =>
    matchesName(candidate.name)
  )) {
    if (candidates.some((candidate) => candidate.local?.id === entry.id)) {
      continue;
    }
    const cloud =
      automations.find((automation) => automation.id === entry.uuid) ?? null;
    candidates.push({ cloud, local: entry });
  }
  if (candidates.length === 1) {
    return candidates[0];
  }
  if (candidates.length === 0) {
    const names = new Set([
      ...automations.map((automation) => automation.name),
      ...hosted.map((entry) => entry.name),
    ]);
    const available = [...names].join(', ') || 'none';
    throw new MetaError(
      `No automation named "${automationName}" was found among the current identity's cloud automations or this machine's. Available automations: ${available}`,
      { reason: 'remote_automation_not_found' }
    );
  }
  throw new MetaError(
    `Multiple automations are named "${automationName}": ${candidates.map(describeRunTargetCandidate).join('; ')}`,
    {
      reason: 'remote_automation_name_ambiguous',
      data: { matchCount: candidates.length },
    }
  );
}

/**
 * Start a run of an automation now, sending it where the web's "Run now"
 * does. A local automation (including a BYOM one) hosted by the standalone
 * daemon running this session is handed to that daemon, since nothing else
 * can reach a local automation without a computer registration. Every other
 * target goes to the backend run endpoint, which decides what can be started
 * on demand. That includes a computer's automation whose files live on this
 * machine: the backend, not this daemon, schedules and records its runs. A
 * customer deployment has no run endpoint, so there this daemon starts every
 * automation it hosts.
 *
 * `callerRun` is the automation run the calling session works for, if any.
 * It is refused its own automation: the run it started would make the same
 * call, and nothing else stops that chain.
 */
export async function runAutomation(
  input: RunAutomationInput,
  callerRun?: AutomationRunContextTagMetadata
): Promise<RunAutomationResult> {
  const target = await findRunTarget(input);
  if (!target) {
    throw new MetaError(
      `Automation ${input.automationId} not found, or not owned by the current identity`,
      {
        reason: 'remote_automation_not_found',
        automationId: input.automationId,
      }
    );
  }
  const { cloud, local } = target;
  const automationId = cloud?.id ?? local!.id;
  if (callerRun && isRunOfTarget(callerRun, target)) {
    throw new MetaError(
      `Automation ${automationId} is the one this run belongs to, and a run cannot start its own automation`,
      { reason: 'remote_automation_self_start', automationId }
    );
  }
  const isPaused =
    cloud?.status === AutomationStatus.Paused ||
    local?.status === AutomationStatus.Paused;
  const isWebhook = cloud ? isWebhookAutomation(cloud) : false;
  if (
    local &&
    (!cloud || isLocalAutomation(cloud) || !isRunAutomationAvailable()) &&
    isOwningDaemonAvailable()
  ) {
    const dispatched = await dispatchLocalAutomationRun(local.id);
    if (!dispatched.success) {
      const { code, message } = dispatched.error;
      switch (code) {
        case 'not_found':
          throw new MetaError(
            `Automation ${automationId} is no longer hosted by this machine's daemon`,
            { reason: 'remote_automation_not_found', automationId }
          );
        // Only a daemon that predates concurrent runs answers this. It is a
        // refusal of the target as it stands, like the run endpoint's 409,
        // not a failure to dispatch.
        case 'already_running':
          throw new MetaError(message, {
            reason: 'local_automation_not_runnable',
            automationId,
          });
        case 'dispatch_failed':
          throw new MetaError(message, {
            reason: 'local_automation_dispatch_failed',
            automationId,
          });
        default:
          assertNever(code);
      }
    }
    return {
      automationId,
      name: cloud?.name ?? local.name,
      sessionId: dispatched.sessionId,
      isPaused,
      isWebhook,
      // A local automation runs on its own machine and chains nothing; the
      // cloud record carries the list when there is one.
      nextAutomationIds: cloud?.nextAutomationIds ?? [],
    };
  }
  if (!cloud) {
    throw new MetaError(
      "Automation exists only as files on this machine and has no cloud record, so only a session this machine's daemon runs can start it",
      { reason: 'remote_automation_local_only', automationId }
    );
  }
  const run = await runCloudAutomation(automationId);
  return {
    automationId,
    name: cloud.name,
    sessionId: run.sessionId,
    isPaused,
    isWebhook,
    nextAutomationIds: cloud.nextAutomationIds,
  };
}

const APPROVAL_LOOKUP_TIMEOUT_MS = 3_000;

function locateCloudRecord(automation: Automation): ExistingAutomationLocation {
  // CI automations run from their repository workflow, not on any machine.
  if (!isManageableAutomation(automation)) {
    return ExistingAutomationLocation.Unknown;
  }
  // Slack and backend-created rows can record no run target at all, which
  // isLocalAutomation's legacy fallback would read as local.
  if (
    !automation.machineId &&
    !automation.computerId &&
    !automation.executionTemplateId
  ) {
    return ExistingAutomationLocation.Unknown;
  }
  return isLocalAutomation(automation)
    ? ExistingAutomationLocation.Local
    : ExistingAutomationLocation.Cloud;
}

/**
 * Where the automation an edit, delete, or run call names actually runs.
 * `machineId` decides (see `isLocalAutomation`), never `computerId`: a machine
 * registered as a BYOM computer stamps its `computerId` on every automation it
 * creates, so those automations come back from the cloud API looking like any
 * remote one while running on the user's own machine. Best effort: a lookup
 * that fails or outlasts {@link APPROVAL_LOOKUP_TIMEOUT_MS}, or a name that
 * matches nothing or several, is `unknown`, and the tool call itself reports
 * why. The approval prompt waits on this lookup, so it must stay bounded.
 */
export async function locateExistingAutomation(
  input: RunAutomationInput & {
    executionLocation?: AutomationExecutionLocation;
  }
): Promise<ExistingAutomationLocation> {
  if (input.executionLocation === 'local') {
    return ExistingAutomationLocation.Local;
  }
  try {
    if (input.executionLocation === 'remote') {
      if (!input.automationId) return ExistingAutomationLocation.Unknown;
      const automation = await withTimeout(
        getCloudAutomation(input.automationId),
        APPROVAL_LOOKUP_TIMEOUT_MS
      );
      return automation
        ? locateCloudRecord(automation)
        : ExistingAutomationLocation.Unknown;
    }
    const target = await withTimeout(
      findRunTarget({
        automationId: input.automationId,
        automationName: input.automationName,
      }),
      APPROVAL_LOOKUP_TIMEOUT_MS
    );
    if (!target) return ExistingAutomationLocation.Unknown;
    const recorded = target.cloud
      ? locateCloudRecord(target.cloud)
      : ExistingAutomationLocation.Unknown;
    // Hosted files place only an automation whose record does not say where
    // it runs: a computer's daemon hosts that computer's automations too.
    return recorded === ExistingAutomationLocation.Unknown && target.local
      ? ExistingAutomationLocation.Local
      : recorded;
  } catch (error) {
    // The lookup's errors spell out the requested and the available
    // automation names, which are user content, so telemetry gets only the
    // kind of failure.
    logWarn('[Automation] Could not locate automation for approval', {
      errorName: error instanceof Error ? error.name : typeof error,
      ...(isTimeoutError(error) ? { timeout: APPROVAL_LOOKUP_TIMEOUT_MS } : {}),
      ...(error instanceof MetaError &&
      typeof error.metadata?.reason === 'string'
        ? { reason: error.metadata.reason }
        : {}),
    });
    return ExistingAutomationLocation.Unknown;
  }
}

/**
 * Newest-first delivery outcomes for a webhook automation, or an empty list
 * for anything else. The delivery log is the only answer to "a delivery
 * arrived, so why was there no run?".
 */
export async function readWebhookDeliveries(
  automation: Automation
): Promise<AutomationWebhookDelivery[]> {
  if (!isWebhookAutomation(automation)) {
    return [];
  }
  const { deliveries } = await listCloudWebhookDeliveries(automation.id);
  return deliveries;
}

/** How many runs ReadAutomation reports. */
const RECENT_RUN_COUNT = 5;

/**
 * The newest runs of an automation: the daemon's run records for one that
 * lives on this machine, the backend's run history for a cloud one. Setup
 * sessions share both histories but never ran the automation, so they are
 * left out; one extra row is fetched so an automation's single setup session
 * does not cost it a run.
 */
export async function readRecentAutomationRuns(
  read: ReadAutomationResult
): Promise<RecentAutomationRuns> {
  if (!read.automation) return { runs: [], incomplete: false };
  if (read.location === 'local') {
    const records = await getLocalAutomationHistory(
      read.automation.id,
      undefined,
      RECENT_RUN_COUNT + 1
    );
    return {
      runs: records
        .filter((record) => !isSetupRunRow(record))
        .slice(0, RECENT_RUN_COUNT)
        .map((record) => ({
          startedAt: Date.parse(record.startedAt),
          status: resolveRunRowStatus({
            status: normalizeDaemonRunStatus(record.status),
            delivery: record.delivery,
          }),
          failureReason: record.failureReason,
          errorMessage: record.errorMessage,
          sessionId: record.sessionId,
        })),
      incomplete: false,
    };
  }
  const { runs, pagination, unreadableRunCount } =
    await listCloudAutomationRuns(read.automation.id, RECENT_RUN_COUNT + 1);
  const executions = runs
    .filter((run) => !isSetupRunRow(run))
    .slice(0, RECENT_RUN_COUNT);
  return {
    runs: executions.map((run) => ({
      startedAt: run.startedAt,
      status: resolveRunRowStatus({
        status: resolveBackendRunStatus(run),
        delivery: run.delivery,
      }),
      failureReason: run.failureReason ?? run.delivery?.reason,
      errorMessage: run.errorMessage,
      triggerSource: run.triggerSource,
      sessionId: run.sessionId,
    })),
    incomplete:
      executions.length === 0 && (pagination.hasMore || unreadableRunCount > 0),
  };
}
