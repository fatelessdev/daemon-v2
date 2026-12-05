import semver from 'semver';

import {
  AutomationRunConfig,
  AutomationSetupState,
  AutomationStatus,
} from '@factory/common/api/v0/automations';

import {
  AUTOMATION_SETUP_TIMEOUT_MS,
  DAEMON_TRACKED_TEMPLATE_SETUP_TIMEOUT_MS,
  SYNC_ATTESTATION_REFRESH_MS,
  SYNC_DAEMON_VERSION_MAX_LENGTH,
} from './constants';

import type {
  AutomationDirClaimPorts,
  AutomationDirClaimResolution,
} from './types';

/**
 * Rules for the automation state a daemon reports, shared by the Global and
 * Prem backends so a daemon is judged the same way whichever server it
 * reports to: the build version a sync stamps, when an unchanged definition
 * re-stamps its attestation, which automation an on-disk folder resolves
 * to, how long a setup may stay `creating` before it is read as failed, and
 * which bookkeeping a resume clears.
 */

/**
 * The build version the syncing daemon reports, normalized to the canonical
 * semver string so a malformed or oversized value is dropped rather than
 * persisted. Same trust level as `hostId`: client-asserted, best-effort.
 */
export function parseSyncDaemonVersion(value: unknown): string | undefined {
  if (
    typeof value !== 'string' ||
    value.length > SYNC_DAEMON_VERSION_MAX_LENGTH
  ) {
    return undefined;
  }
  return semver.valid(value) ?? undefined;
}

/**
 * Narrows a daemon-reported pending-setup state to the states a daemon may
 * legitimately report. `complete` is deliberately excluded: completion is
 * conveyed by the automation syncing as a regular entry (files on disk),
 * never by a pending-setup report.
 */
export function parseReportableSetupState(
  value: unknown
): AutomationSetupState | undefined {
  switch (value) {
    case AutomationSetupState.Creating:
      return AutomationSetupState.Creating;
    case AutomationSetupState.NeedsInput:
      return AutomationSetupState.NeedsInput;
    case AutomationSetupState.Failed:
      return AutomationSetupState.Failed;
    default:
      return undefined;
  }
}

/**
 * Whether a sync that reports a definition's files, and changes nothing else
 * about it, still has to re-stamp `lastSyncedAt` (see
 * SYNC_ATTESTATION_REFRESH_MS). An undatable stamp is always re-stamped.
 */
export function isSyncAttestationDue(
  lastSyncedAtMs: number | undefined,
  nowMs: number
): boolean {
  return (
    lastSyncedAtMs === undefined ||
    nowMs - lastSyncedAtMs >= SYNC_ATTESTATION_REFRESH_MS
  );
}

/**
 * Decides, before a definition is created for an id the server has never
 * seen, whether the folder already belongs to a live record. One folder is
 * one automation, so an unknown id on a claimed folder means the folder's
 * state file lost its identity and discovery re-minted; creating would
 * register a duplicate.
 *
 * First-writer-wins: an absent claim is taken write-if-absent, and the loser
 * of a concurrent race learns the winner's claim and adopts. A claim is only
 * adoptable while its record is live, same-owner, still stamped under this
 * key, and still run from its files: a tombstoned record (a deleted folder
 * recreated later is a new automation), one restamped under another key
 * (the folder was renamed after the claim was written), or one moved onto
 * the organization default (its files stay behind, but nothing runs them)
 * has its claim re-pointed at the new id, and a record missing entirely
 * only happens mid-race, so it is adopted rather than duplicated. Re-points are conditioned on the holder resolved here, so
 * two concurrent minters cannot both take a dead claim; the loser re-resolves
 * once and adopts whatever won. A claim released before its holder was read
 * leaves the definition unstamped, so the update path retries the claim.
 *
 * Fails open to `own` on any error: a claims outage degrades to pre-dedupe
 * behaviour and never blocks a sync.
 */
export async function resolveAutomationDirClaim(params: {
  dirKey: string;
  automationId: string;
  ownerId: string;
  ports: AutomationDirClaimPorts;
  retryOnLostRepoint?: boolean;
}): Promise<AutomationDirClaimResolution> {
  const { dirKey, automationId, ownerId, ports } = params;
  try {
    const holderId = await ports.claim();
    if (holderId === null || holderId === automationId) {
      return { kind: 'own', claimRecorded: holderId === automationId };
    }
    const holder = await ports.readHolder(holderId);
    if (!holder) {
      ports.logInfo(
        '[Automation] Automation adopted claimed identity before its record materialized',
        { automationId: holderId, oldId: automationId }
      );
      return { kind: 'adopt', canonicalId: holderId };
    }
    const holderIsOwner = ports.isOwner?.(holder);
    if (
      holderIsOwner !== false &&
      (holder.deletedAt ||
        holder.runConfig === AutomationRunConfig.OrgDefault ||
        (typeof holder.dirKey === 'string' && holder.dirKey !== dirKey))
    ) {
      if (await ports.repoint(holderId)) {
        ports.logInfo('[Automation] Automation directory claim re-pointed', {
          automationId,
          oldId: holderId,
        });
        return { kind: 'own', claimRecorded: true };
      }
      if (params.retryOnLostRepoint ?? true) {
        return await resolveAutomationDirClaim({
          ...params,
          retryOnLostRepoint: false,
        });
      }
      return { kind: 'own', claimRecorded: false };
    }
    if (holder.ownerId !== ownerId || holderIsOwner === false) {
      // Unreachable while the key preimage includes the authenticated owner;
      // never bind identities across owners regardless.
      ports.logWarn('[Automation] Automation directory claim owner mismatch', {
        automationId,
        oldId: holderId,
      });
      return { kind: 'own', claimRecorded: false };
    }
    ports.logInfo(
      '[Automation] Automation adopted canonical identity for directory',
      {
        automationId: holderId,
        oldId: automationId,
      }
    );
    return { kind: 'adopt', canonicalId: holderId };
  } catch (error) {
    ports.logWarn('[Automation] Failed to resolve automation directory claim', {
      automationId,
      cause: error,
    });
    return { kind: 'own', claimRecorded: false };
  }
}

interface SetupTimeoutFields {
  setupState?: AutomationSetupState;
  computerId?: string;
  executionTemplateId?: string;
  createdAt: number;
  setupSessionId?: string;
  setupStartedAt?: number;
}

/**
 * Whether a deferScaffold create has waited too long for its setup session,
 * counted from the latest setup attempt. A template-backed setup a daemon
 * has reported gets the longer cap, since that daemon reports `failed`
 * itself when the session dies.
 */
export function isSetupTimedOut(automation: SetupTimeoutFields): boolean {
  if (
    automation.setupState !== AutomationSetupState.Creating ||
    !(automation.computerId || automation.executionTemplateId)
  ) {
    return false;
  }
  const timeoutMs =
    !automation.computerId && automation.setupSessionId
      ? DAEMON_TRACKED_TEMPLATE_SETUP_TIMEOUT_MS
      : AUTOMATION_SETUP_TIMEOUT_MS;
  return (
    Date.now() - (automation.setupStartedAt ?? automation.createdAt) > timeoutMs
  );
}

/**
 * The pause bookkeeping every Paused -> Active resume clears, so a resumed
 * automation starts clean: a stale `pausedReason` cannot survive a later
 * manual pause, and a workstream move's or archive's hold
 * (`workstreamMovePausedFor`, `workstreamArchivePausedFor`) cannot make the
 * move or the unarchive resume a pause the owner makes after this resume.
 * `deleteField` is the storage's field deletion.
 */
export function autoPauseClearUpdates<TDelete>(
  deleteField: TDelete
): Record<
  | 'pausedReason'
  | 'consecutiveFailureCount'
  | 'daemonPausePending'
  | 'workstreamMovePausedFor'
  | 'workstreamArchivePausedFor',
  TDelete
> {
  return {
    pausedReason: deleteField,
    consecutiveFailureCount: deleteField,
    daemonPausePending: deleteField,
    workstreamMovePausedFor: deleteField,
    workstreamArchivePausedFor: deleteField,
  };
}

/**
 * The field a `workstream_archived` pause writes beside its reason: the
 * workstream (its orchestrator session id) whose archive paused the
 * automation, so unarchiving that workstream resumes it and nothing else.
 * Any resume clears it (`autoPauseClearUpdates`).
 */
export function workstreamArchivePauseUpdate(orchestratorSessionId: string): {
  workstreamArchivePausedFor: string;
} {
  return { workstreamArchivePausedFor: orchestratorSessionId };
}

/**
 * The field an owner's resume writes beside `autoPauseClearUpdates` on an
 * automation an agent of a workstream created: the owner chose to keep it
 * running, so an archive of that workstream made before this resume no
 * longer pauses it, and the next archive does (`judgeWorkstreamArchive`).
 * `stored` is the automation as the resuming write reads it. An unarchive's
 * own resume does not write it.
 */
export function workstreamArchiveResumeUpdate(
  stored: { status?: unknown; creationWorkstreamId?: unknown },
  nowMs: number
): { workstreamArchiveResumedAt?: number } {
  return stored.status === AutomationStatus.Paused &&
    typeof stored.creationWorkstreamId === 'string' &&
    stored.creationWorkstreamId.trim() !== ''
    ? { workstreamArchiveResumedAt: nowMs }
    : {};
}
