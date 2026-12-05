import {
  AutomationRunConfig,
  AutomationStatus,
  AutomationTriggerType,
} from '@factory/common/api/v0/automations';
import {
  MISSION_AGENT_COMPUTER_NAME_PATTERN,
  MISSION_AGENT_COMPUTER_NAME_PREFIX,
  MISSION_ORCHESTRATOR_COMPUTER_NAME_PATTERN,
} from '@factory/common/session';
import { LOCAL_MACHINE_ID } from '@factory/droid-sdk-core/protocol/daemon';

import { assertNever } from '../errors';

import type {
  AutomationRunTarget,
  ComputerAutomationTarget,
  AutomationRunTargetLabelFormatter,
} from './types';
import type { RecordRunDeliveryRequest } from '@factory/common/api/v0/automations';

/**
 * Whether a scheduled automation runs on the local machine (this user's own
 * desktop daemon) rather than a remote Factory computer.
 *
 * `machineId` is the source of truth: the daemon stamps it at sync time
 * (`LOCAL_MACHINE_ID` for the local daemon, the computer's id for a computer
 * daemon) and the create path sets it from the chosen computer's `isLocal`
 * flag. We deliberately do NOT key on `computerId`: a local machine registered
 * as a custom-model (BYOM) computer stamps every automation it creates with
 * that `computerId`, so a `computerId` is present on genuinely-local
 * automations too and cannot distinguish local from remote.
 *
 * Records that predate `machineId` (or carry an empty one) fall back to the
 * legacy `computerId`-presence heuristic so their behavior is unchanged. An
 * automation on the organization default, or one with a GitHub trigger, has
 * neither target field but is backend-dispatched, so it is never local.
 */
export function isLocalAutomation(automation: {
  machineId?: string;
  computerId?: string;
  executionTemplateId?: string;
  runConfig?: AutomationRunConfig;
  triggerType?: AutomationTriggerType;
}): boolean {
  if (automation.machineId) {
    return automation.machineId === LOCAL_MACHINE_ID;
  }
  return (
    !automation.computerId &&
    !automation.executionTemplateId &&
    automation.runConfig !== AutomationRunConfig.OrgDefault &&
    automation.triggerType !== AutomationTriggerType.Github
  );
}

/**
 * The machine that owns a local automation, by the one rule every decider
 * on Global and Prem applies: the machine its target session runs on when
 * it delivers into a local session, else the machine its record names (the
 * first to sync it). A decider that reads no target session says so with
 * `targetSessionHostId: undefined`, as the reports of a standalone run do.
 */
export function owningHostId({
  storedHostId,
  targetSessionHostId,
}: {
  storedHostId: string | undefined;
  /** The machine of the automation's target session, when the decider read it as a local session. */
  targetSessionHostId: string | undefined;
}): string | undefined {
  return targetSessionHostId ?? storedHostId;
}

/**
 * Whether a local automation's shared-session delivery report comes from a
 * machine that does not own the automation, on Global and Prem alike. Only
 * the owning machine runs it, so another machine's runs are not the
 * automation's and their reports are refused. The owner is the one the sync
 * names (`owningHostId`), so a stamp an older sync left on another machine
 * refuses none of the owner's reports.
 *
 * A daemon names the machine it runs on (`hostId`). One that predates the
 * field names none, and the one tell left is a target it reports unavailable
 * that is still a live local session: the machine that session runs on owns
 * the automation and can see it, so the report came from another machine.
 * The cost falls on an owner still on such a daemon whose machine lost a
 * session the backend still holds: its target-gone report is refused like a
 * non-owner's, which would otherwise pause the automation for an owner that
 * can deliver. An archived or missing session is one the owner cannot
 * deliver into either, so such a report stands.
 */
export function isDeliveryReportFromAnotherMachine({
  storedHostId,
  report,
  target,
}: {
  storedHostId: string | undefined;
  report: Pick<RecordRunDeliveryRequest, 'hostId' | 'status' | 'reason'>;
  /** The target session as the owner's local session; absent when it cannot be read as one. */
  target: { hostId: string; archived: boolean } | undefined;
}): boolean {
  if (report.hostId) {
    const ownerHostId = owningHostId({
      storedHostId,
      targetSessionHostId: target?.hostId,
    });
    return !!ownerHostId && report.hostId !== ownerHostId;
  }
  return (
    report.status === 'failed' &&
    report.reason === 'target_session_unavailable' &&
    !!target &&
    !target.archived
  );
}

/**
 * Whether a computer's daemon reports a local automation. The API cannot move
 * a local automation onto a computer, and a sync does not move a record to
 * the machine that reports its files, so the report is of a copy of its
 * folder, and the machine that owns the automation runs it:
 * the copy changes nothing, on Global and Prem alike, like a report from
 * another machine. The other way stays open: a local daemon may take an
 * automation a create classified as a computer's, as a custom-model (BYOM)
 * machine's daemon does for one created on that machine's computer, and a
 * sync cannot tell that from a copy. A record that names no machine yet
 * takes the side of the first report that names one.
 */
export function isLocalAutomationCopyOnComputer(
  stored: { machineId?: string },
  reported: { machineId?: string | null }
): boolean {
  return (
    stored.machineId === LOCAL_MACHINE_ID &&
    !!reported.machineId &&
    reported.machineId !== LOCAL_MACHINE_ID
  );
}

/**
 * Deleting a computer pauses its live, Active, computer-hosted automations;
 * daemon-local schedules survive deregistration.
 */
export function isPausedByComputerDeletion(
  automation: ComputerAutomationTarget,
  computerId: string
): boolean {
  return (
    !automation.deletedAt &&
    automation.status === AutomationStatus.Active &&
    automation.computerId === computerId &&
    !isLocalAutomation({
      computerId,
      machineId:
        typeof automation.machineId === 'string'
          ? automation.machineId
          : undefined,
    })
  );
}

/**
 * Whether a local automation was created on a machine registered as a
 * custom-model (BYOM) computer: it is local (`machineId` is `LOCAL_MACHINE_ID`)
 * yet also carries the `computerId` the machine stamps on everything it creates.
 *
 * This is the distinguishing marker for the "local BYOM" class, which is
 * file-backed like any local automation but is also reachable over the relay by
 * `computerId` when viewed from another machine or the web, and which the
 * backend can start on its owning daemon (the manual Run endpoint and the
 * chain dispatcher). It is a strict subset of {@link isLocalAutomation}.
 */
export function isLocalByomAutomation(automation: {
  machineId?: string;
  computerId?: string;
}): boolean {
  return isLocalAutomation(automation) && Boolean(automation.computerId);
}

/**
 * Whether this is a local BYOM automation viewed off its owning machine (its
 * files are not locally present), reached over the relay by `computerId`.
 * These rows connect back to the user's own ("owning") machine, which selects
 * the "owning machine" connect copy and the relay dispatch target.
 *
 * `isLocallyPresent` is the daemon merged-list flag: `true` only when the
 * connected local daemon holds the automation's on-disk files.
 */
export function isByomOverRelayAutomation(automation: {
  machineId?: string;
  computerId?: string;
  isLocallyPresent?: boolean;
}): boolean {
  return (
    isLocalByomAutomation(automation) && automation.isLocallyPresent !== true
  );
}

/**
 * Whether the current machine is the recorded owner of this automation's
 * on-disk files: the doc's `hostId` (stamped by the sync route from the
 * owning daemon's host identity) matches the local daemon's `hostId`. Used to
 * allow deleting a pure-local automation whose files are gone (an orphaned
 * doc) from the machine that created it. Best-effort identity, not a security
 * boundary: `hostId` is client-asserted and absent on docs whose files never
 * synced.
 */
export function isHostOwnedAutomation(
  automation: { hostId?: string },
  localHostId: string | undefined
): boolean {
  return Boolean(localHostId && automation.hostId === localHostId);
}

/**
 * Whether an automation's runs start on a fresh execution-template Computer
 * and deliver into no existing session: the rule the run dispatch marks
 * `hostedOnExecutionTemplate` by (`startRemoteAutomationRun`). Such an
 * automation keeps its memory in the cloud copy, since no disk outlives a
 * run; the CLI and the backend both classify by this one rule.
 */
export function isExecutionTemplateBacked(automation: {
  executionTemplateId?: string;
  targetSessionId?: string;
}): boolean {
  // A stored record can carry a legacy `null`, which the response schema
  // normalizes to absent and the Firestore normalizer passes through.
  return (
    typeof automation.executionTemplateId === 'string' &&
    automation.executionTemplateId.length > 0 &&
    !automation.targetSessionId
  );
}

/**
 * What each trigger type whose runs keep nothing under `memory/` is called
 * when a caller is told so. Runs of these automations start from the prompt
 * on the backend, on a fresh process each time, so there is no memory
 * directory to read or edit; the backend's memory routes and the CLI's
 * memory tools both refuse such an automation by this one list.
 */
const MEMORYLESS_TRIGGER_LABELS: Partial<
  Record<AutomationTriggerType, string>
> = {
  [AutomationTriggerType.Webhook]: 'webhook',
  [AutomationTriggerType.Slack]: 'Slack',
  [AutomationTriggerType.Automation]: 'chained',
  [AutomationTriggerType.CI]: 'CI',
  [AutomationTriggerType.Github]: 'GitHub',
};

/** The caller-facing name of a memoryless trigger type; `undefined` for a trigger whose runs keep memory. */
export function describeMemorylessAutomationTrigger(
  triggerType: AutomationTriggerType
): string | undefined {
  return MEMORYLESS_TRIGGER_LABELS[triggerType];
}

/** Whether runs of this trigger type keep nothing under `memory/` (see {@link describeMemorylessAutomationTrigger}). */
export function isMemorylessAutomationTrigger(
  triggerType: AutomationTriggerType
): boolean {
  return describeMemorylessAutomationTrigger(triggerType) !== undefined;
}

/**
 * Whether the automation runs from its backend record alone: Slack, webhook,
 * chained, and GitHub automations keep no files on any computer, so the
 * backend starts their runs and an edit session changes the record itself.
 */
export function isDocSourcedAutomation(automation: {
  triggerType?: AutomationTriggerType;
}): boolean {
  const { triggerType } = automation;
  return (
    triggerType !== undefined &&
    triggerType !== AutomationTriggerType.CI &&
    isMemorylessAutomationTrigger(triggerType)
  );
}

/**
 * Whether placing an automation of `triggerType` on the creator's own machine
 * (their daemon, `LOCAL_MACHINE_ID`, or a self-hosted computer) makes it a
 * local automation whose files the daemon keeps. Doc-sourced automations are
 * backend automations wherever they run. Create and fork, backend and
 * frontend, classify a new automation by this rule.
 */
export function placesLocalAutomation({
  triggerType,
  onOwnMachine,
}: {
  triggerType: AutomationTriggerType;
  onOwnMachine: boolean;
}): boolean {
  return onOwnMachine && !isDocSourcedAutomation({ triggerType });
}

/**
 * Whether a "Run on" computer can host an automation of `triggerType`.
 * `isLocal` marks the viewer's own machine and `isByom` a self-hosted
 * registration, so the viewer's machine registered over the relay has both.
 *
 * - Scheduled: any computer; on the viewer's own machine it is local.
 * - Doc-sourced (Slack, webhook, chained): any computer the backend can
 *   reach, which is every registered one. The viewer's own machine
 *   qualifies only when registered; unregistered, it has no computer record
 *   to dispatch to.
 * - CI: runs in its repository's workflow, so never the viewer's machine.
 * - GitHub: none; Factory provisions the computer.
 */
export function canAutomationTargetComputer(
  triggerType: AutomationTriggerType,
  computer: { isLocal?: boolean; isByom?: boolean }
): boolean {
  switch (triggerType) {
    case AutomationTriggerType.Schedule:
      return true;
    case AutomationTriggerType.Github:
      return false;
    case AutomationTriggerType.CI:
      return !computer.isLocal;
    case AutomationTriggerType.Slack:
    case AutomationTriggerType.Webhook:
    case AutomationTriggerType.Automation:
      return !computer.isLocal || computer.isByom === true;
    default:
      return assertNever(triggerType);
  }
}

/**
 * Whether `automation` keeps no `memory/` at all: its runs start from the
 * prompt on the backend (a memoryless trigger type) or are delivered into
 * an existing session, which keeps nothing under `memory/` either. The one
 * rule the backend's memory routes and host resolution and the CLI's memory
 * tools classify by: such an automation's run records live on the backend
 * alone, whatever computer the record also names, and its memory cannot be
 * read or edited anywhere.
 */
export function isMemorylessAutomation(automation: {
  triggerType: AutomationTriggerType;
  targetSessionId?: string | null;
}): boolean {
  return (
    isMemorylessAutomationTrigger(automation.triggerType) ||
    Boolean(automation.targetSessionId)
  );
}

/**
 * Whether this automation is reached over a live connection the user opens
 * (the "Connect to computer" flow): a remote (managed) computer automation, or
 * a local BYOM automation viewed off its owning machine. A pure-local
 * automation, or a BYOM one on its owning machine, is served by the local
 * daemon instead and can only be managed there.
 */
export function isConnectableComputerAutomation(automation: {
  machineId?: string;
  computerId?: string;
  executionTemplateId?: string;
  runConfig?: AutomationRunConfig;
  isLocallyPresent?: boolean;
}): boolean {
  // Neither has a machine of its own to connect to: each run gets one.
  if (
    automation.executionTemplateId ||
    automation.runConfig === AutomationRunConfig.OrgDefault
  ) {
    return false;
  }
  return (
    !isLocalAutomation(automation) || isByomOverRelayAutomation(automation)
  );
}

/**
 * Single source of truth for resolving an automation's run target across all
 * "Runs on" surfaces (list column, edit page, detail panel, Slack overview),
 * on web and desktop alike.
 *
 * Name resolution is backend-only and synchronous: the server-denormalized
 * `computerName` on the row, then the caller's bulk computers list. The
 * daemon is never consulted: computer records are backend-exclusive state,
 * and local rows are tautologically "the machine that owns the files".
 *
 * Locality is checked via `isLocallyPresent` (viewer-relative) before
 * `computerId` so a local BYOM automation on its owning machine reads as
 * "this machine" rather than as its own registration. The `local-machine`
 * arm checks `machineId` strictly (not {@link isLocalAutomation}'s legacy
 * fallback) so Slack/legacy rows without any target stay `unset`.
 *
 * A computer named after a workstream session resolves to that session, with
 * the agent's title from `agentTitlesBySessionId` when the caller has it.
 */
export function resolveAutomationRunTarget(
  automation: {
    machineId?: string;
    computerId?: string;
    computerName?: string;
    executionTemplateId?: string;
    executionTemplateName?: string;
    runConfig?: AutomationRunConfig;
    isLocallyPresent?: boolean;
  },
  computerNamesById?: Record<string, string>,
  agentTitlesBySessionId?: Record<string, string>
): AutomationRunTarget {
  const { computerId, executionTemplateId } = automation;
  const name =
    automation.computerName ??
    (computerId ? computerNamesById?.[computerId] : undefined);
  if (automation.isLocallyPresent) {
    return { kind: 'this-machine', name };
  }
  if (automation.runConfig === AutomationRunConfig.OrgDefault) {
    return { kind: 'org-default' };
  }
  if (executionTemplateId) {
    return automation.executionTemplateName
      ? {
          kind: 'execution-template',
          executionTemplateId,
          name: automation.executionTemplateName,
        }
      : { kind: 'unknown-execution-template', executionTemplateId };
  }
  if (computerId) {
    if (!name) return { kind: 'unknown-computer', computerId };
    if (MISSION_AGENT_COMPUTER_NAME_PATTERN.test(name)) {
      const agentSessionId = name.slice(
        MISSION_AGENT_COMPUTER_NAME_PREFIX.length
      );
      const title = agentTitlesBySessionId?.[agentSessionId];
      return {
        kind: 'workstream-agent',
        computerId,
        ...(title ? { title } : {}),
      };
    }
    if (MISSION_ORCHESTRATOR_COMPUTER_NAME_PATTERN.test(name)) {
      return { kind: 'workstream-orchestrator', computerId };
    }
    return { kind: 'computer', computerId, name };
  }
  if (automation.machineId === LOCAL_MACHINE_ID) {
    return { kind: 'local-machine' };
  }
  return { kind: 'unset' };
}

/**
 * Canonical display label for a resolved run target. `muted` marks the
 * degraded arms so surfaces render them in muted styling. Surfaces may only
 * deviate for `unset` (e.g. table cells render an em dash instead).
 * An optional formatter localizes copy; omit it for the English CLI label.
 * Resolved computer/environment names remain data, never translation keys.
 */
export function getAutomationRunTargetLabel(
  target: AutomationRunTarget,
  formatLabel?: AutomationRunTargetLabelFormatter
): {
  text: string;
  muted: boolean;
} {
  switch (target.kind) {
    case 'this-machine':
      return {
        text: target.name
          ? (formatLabel?.('thisMachineWithName', target.name) ??
            `This machine (${target.name})`)
          : (formatLabel?.('thisMachine') ?? 'This machine'),
        muted: false,
      };
    case 'computer':
      return { text: target.name, muted: false };
    case 'unknown-computer':
      return {
        text: formatLabel?.('unknownComputer') ?? 'Unknown computer',
        muted: true,
      };
    case 'workstream-agent':
      return {
        text: target.title
          ? (formatLabel?.('workstreamAgent', target.title) ??
            `Agent: ${target.title}`)
          : (formatLabel?.('workstreamAgentUntitled') ?? 'Workstream agent'),
        muted: false,
      };
    case 'workstream-orchestrator':
      return {
        text: formatLabel?.('workstreamOrchestrator') ?? 'Orchestrator',
        muted: false,
      };
    case 'execution-template':
      return {
        text:
          formatLabel?.('environment', target.name) ??
          `${target.name} (environment)`,
        muted: false,
      };
    case 'unknown-execution-template':
      return {
        text: formatLabel?.('unknownEnvironment') ?? 'Unknown environment',
        muted: true,
      };
    case 'local-machine':
      return {
        text: formatLabel?.('localMachine') ?? 'Local machine',
        muted: true,
      };
    case 'org-default':
      return {
        text: formatLabel?.('orgDefault') ?? 'Organization default',
        muted: false,
      };
    case 'unset':
    default:
      return { text: formatLabel?.('notSet') ?? 'Not set', muted: true };
  }
}
