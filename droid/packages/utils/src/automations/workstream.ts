import { WorkstreamArchiveVerdict } from './enums';

import type { WorkstreamArchive } from './types';

/**
 * Tag prefix stamped on automations that belong to a Software Factory
 * workstream (`sf-workstream:<workstreamId>`), written by the workstream
 * creation skill. Automations created before the dedicated `workstreamId`
 * field existed carry only this tag, so it doubles as the read-time backfill
 * for the workstream linkage.
 */
const SF_WORKSTREAM_TAG_PREFIX = 'sf-workstream:';

/**
 * Derives a Software Factory workstream id from the legacy
 * `sf-workstream:<id>` lifecycle tag. Malformed tags carrying an empty or
 * whitespace-only id are skipped so a later well-formed tag still resolves.
 * Returns undefined when no tag carries a usable id.
 */
export function getWorkstreamIdFromTags(
  tags: readonly string[] | undefined
): string | undefined {
  for (const candidate of tags ?? []) {
    if (!candidate.startsWith(SF_WORKSTREAM_TAG_PREFIX)) continue;
    const workstreamId = candidate
      .slice(SF_WORKSTREAM_TAG_PREFIX.length)
      .trim();
    if (workstreamId) return workstreamId;
  }
  return undefined;
}

/**
 * Resolves the Software Factory workstream an automation belongs to, if any:
 * the durable `workstreamId` field when present, otherwise the legacy
 * `sf-workstream:<id>` lifecycle tag. Returns undefined for automations with
 * no workstream linkage. Use to tell workstream-generated automations apart
 * from user-created ones (e.g. the org list's workstream-visibility toggle).
 *
 * An empty or whitespace-only field is treated as absent, matching how the
 * daemon sync normalizes the value before persisting it, so a malformed field
 * cannot mask a usable legacy tag.
 */
export function getAutomationWorkstreamId(automation: {
  workstreamId?: string | null;
  tags?: readonly string[];
}): string | undefined {
  return (
    automation.workstreamId?.trim() || getWorkstreamIdFromTags(automation.tags)
  );
}

/**
 * What archiving a workstream means for an automation one of its agents
 * created: the archive pauses it, unless its owner resumed it after the
 * archive (`workstreamArchiveResumedAt`, stamped by every owner resume,
 * `workstreamArchiveResumeUpdate`), which keeps it running until the
 * workstream is archived again. `archive` must be the workstream's archive
 * as its orchestrator's lifecycle read reports it now.
 */
export function judgeWorkstreamArchive(
  automation: {
    ownerId: string;
    ownerPrincipalKind?: string | null;
    workstreamArchiveResumedAt?: number;
  },
  archive: WorkstreamArchive
): WorkstreamArchiveVerdict {
  if (
    archive.ownerId !== automation.ownerId ||
    archive.ownerPrincipalKind !== (automation.ownerPrincipalKind ?? 'human')
  ) {
    return WorkstreamArchiveVerdict.OrchestratorOwnerDiffers;
  }
  return (automation.workstreamArchiveResumedAt ?? -Infinity) >=
    archive.archivedAtMs
    ? WorkstreamArchiveVerdict.Resumed
    : WorkstreamArchiveVerdict.Pause;
}

/**
 * The archive of a workstream whose orchestrator session's lifecycle read is
 * `session`, or `undefined` while it is not archived. An orchestrator that is
 * missing, deleted or purged reads as not archived. An `archivedAt` that does
 * not parse dates the archive at the epoch, so any owner resume outlasts it.
 */
export function workstreamArchiveOf(
  session: {
    owner: string;
    ownerPrincipalKind: string;
    archivedAt?: string | null;
    deletedAt?: string | null;
    purgedAt?: string | null;
  } | null
): WorkstreamArchive | undefined {
  if (!session?.archivedAt || session.deletedAt || session.purgedAt) {
    return undefined;
  }
  const archivedAtMs = Date.parse(session.archivedAt);
  return {
    ownerId: session.owner,
    ownerPrincipalKind: session.ownerPrincipalKind,
    archivedAtMs: Number.isFinite(archivedAtMs) ? archivedAtMs : 0,
  };
}

/**
 * Whether an automation belongs to a workstream (a Missions v2 mission): it
 * delivers into one of the workstream's sessions (the orchestrator or an
 * agent), or an agent of the workstream created it (`creationWorkstreamId`,
 * stamped server-side). Unrelated to the Software Factory `workstreamId`
 * above. Callers own `sessionIds`, which must include the orchestrator's id.
 */
export function isMissionAutomation(
  automation: {
    targetSessionId?: string | null;
    creationWorkstreamId?: string | null;
  },
  {
    missionId,
    sessionIds,
  }: { missionId: string; sessionIds: ReadonlySet<string> }
): boolean {
  return (
    (!!automation.targetSessionId &&
      sessionIds.has(automation.targetSessionId)) ||
    automation.creationWorkstreamId === missionId
  );
}
