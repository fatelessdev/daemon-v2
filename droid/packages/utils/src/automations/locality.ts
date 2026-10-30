import { AutomationRunConfig } from '@factory/common/api/v0/automations';
import { LOCAL_MACHINE_ID } from '@factory/droid-sdk-core/protocol/daemon';

import type {
  AutomationRunTarget,
  AutomationRunTargetLabelFormatter,
} from './types';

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
 * automation on the organization default has neither target field but is
 * backend-dispatched, so it is never local.
 */
export function isLocalAutomation(automation: {
  machineId?: string;
  computerId?: string;
  executionTemplateId?: string;
  runConfig?: AutomationRunConfig;
}): boolean {
  if (automation.machineId) {
    return automation.machineId === LOCAL_MACHINE_ID;
  }
  return (
    !automation.computerId &&
    !automation.executionTemplateId &&
    automation.runConfig !== AutomationRunConfig.OrgDefault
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
  computerNamesById?: Record<string, string>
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
    return name
      ? { kind: 'computer', computerId, name }
      : { kind: 'unknown-computer', computerId };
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
