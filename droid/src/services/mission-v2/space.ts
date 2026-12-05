import {
  SHARED_FOLDERS_COMPLIANCE_DISABLED_CODE,
  SHARED_FOLDERS_DISABLED_CODE,
} from '@factory/common/organization';
import { MetaError } from '@factory/logging/errors';
import { getMissionV2SpaceId } from '@factory/utils/session';

import { SharedFolderOffReason } from '@/services/space-sync/enums';
import { getSpaceSyncService } from '@/services/space-sync/SpaceSyncService';
import type { SpaceSyncApi } from '@/services/space-sync/types';

import type { ContextDocumentMetadata } from '@factory/droid-sdk-core/protocol/context';
import type { SessionTag } from '@factory/droid-sdk-core/protocol/session';

/**
 * Every document in the space that is not retired, across all pages, and
 * the entries the listing left out because this version can't read them:
 * their paths where readable, and a count of those without one, which could
 * be any path.
 */
export async function listLiveDocumentsWithOmissions(
  api: SpaceSyncApi
): Promise<{
  documents: ContextDocumentMetadata[];
  omittedPaths: string[];
  unnamedOmissions: number;
}> {
  const documents: ContextDocumentMetadata[] = [];
  const omittedPaths: string[] = [];
  let unnamedOmissions = 0;
  let cursor: string | undefined;
  do {
    const page = await api.listDocuments(cursor);
    for (const document of page.items) {
      if (!document.retiredAt) documents.push(document);
    }
    omittedPaths.push(...(page.omittedPaths ?? []));
    unnamedOmissions +=
      (page.omittedItems ?? 0) - (page.omittedPaths?.length ?? 0);
    cursor = page.nextCursor;
  } while (cursor);
  return { documents, omittedPaths, unnamedOmissions };
}

/** Every document in the space that is not retired, across all pages. */
export async function listLiveDocuments(
  api: SpaceSyncApi
): Promise<ContextDocumentMetadata[]> {
  return (await listLiveDocumentsWithOmissions(api)).documents;
}

/**
 * Whether the orchestrator `sessionId`'s workstream can keep tasks: its
 * shared folder is a Prem space, or will be, and the organization has not
 * turned it off. A local directory holds no tasks, and a space refused or
 * revoked keeps no task `requireMissionSpaceId` would hand the task tools.
 */
export function canWorkstreamHoldTasks(
  sessionId: string,
  tags: readonly SessionTag[] | undefined
): boolean {
  const spaceSync = getSpaceSyncService();
  return (
    !spaceSync.isOneMachineOrchestrator(sessionId, tags) &&
    spaceSync.sharedFolderOffReason(sessionId, getMissionV2SpaceId(tags)) ===
      undefined
  );
}

/**
 * The workstream's shared space as `sessionId`, the session the tool runs in,
 * was prepared with it, for workstream features that keep their files there.
 * An orchestrator creates the space first when it has none. An agent gets the
 * space it attached to wherever it runs: only the session running in this
 * process gets prepared, so on an agent's computer preparing its
 * orchestrator's session would find nothing.
 */
export async function requireMissionSpaceId(
  sessionId: string
): Promise<string> {
  const spaceId = await getSpaceSyncService().prepareMissionSession(sessionId, {
    ignoreRetryDelay: true,
  });
  const offReason = getSpaceSyncService().sharedFolderOffReason(
    sessionId,
    spaceId
  );
  if (offReason === SharedFolderOffReason.Compliance) {
    throw new MetaError(
      "Factory's storage policy for your organization doesn't allow a Shared File Space, and this needs the workstream's Shared File Space.",
      {
        sessionId,
        reason: SHARED_FOLDERS_COMPLIANCE_DISABLED_CODE,
      }
    );
  }
  if (offReason) {
    throw new MetaError(
      "Store Shared Folders is turned off for your organization, and this needs the workstream's Shared File Space. An organization manager can turn on Store Shared Folders in Enterprise Controls.",
      { sessionId, reason: SHARED_FOLDERS_DISABLED_CODE }
    );
  }
  if (!spaceId) {
    throw new MetaError(
      "This workstream's Shared File Space is not available yet, and this needs it. Try again shortly.",
      { sessionId, reason: 'mission_space_unavailable' }
    );
  }
  return spaceId;
}
