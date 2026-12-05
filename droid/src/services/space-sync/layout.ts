import * as fs from 'fs';
import * as path from 'path';

import { logWarnOnce } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getFactoryHome } from '@factory/runtime/cli';
import { resolveWorkstreamSharedFolderSync } from '@factory/runtime/cli/home';
import { getFactoryDirName } from '@factory/utils/environment';
import { SPACE_MIRROR_DIR_NAMES } from '@factory/utils/session';

import { SpacesPathKind } from '@/services/space-sync/enums';
import type {
  SpaceLayout,
  SpacesPathLocation,
} from '@/services/space-sync/types';

/**
 * On-disk layout of mirrored shared-context spaces, one copy per machine:
 *
 *   <factory dir>/spaces/<spaceId>/
 *     docs/<document path>                     read-only copy of the documents
 *     sessions/<sessionId>.jsonl, index.json   read-only transcripts
 *     .sync/
 *       docs.json, sessions.json               what each copy holds
 *       attachments/<sessionId>.json           sessions attached to the space
 *       rejected/                              edits the server did not accept
 *
 * Agents never write here with file tools; documents change only through
 * `droid space doc edit` / `doc write`, which publish first and then update
 * the copy.
 */

const ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isContextId(value: string): boolean {
  return ID_PATTERN.test(value);
}

/**
 * The local shared folder of the workstream `orchestratorSessionId` leads,
 * if it has one. Only a context id names a local folder, and a workstream
 * with a Prem space has none. Callers describe the folder rather than place
 * it, so one that can't be looked up, such as under a directory this process
 * can't search, is reported once and read as absent instead of failing them.
 */
export function findWorkstreamLocalFolder(
  query: Parameters<typeof resolveWorkstreamSharedFolderSync>[0]
): string | undefined {
  if (!isContextId(query.orchestratorSessionId)) return undefined;
  try {
    const folder = resolveWorkstreamSharedFolderSync(query);
    return folder.kind === 'local' ? folder.path : undefined;
  } catch (error) {
    logWarnOnce(
      `workstreamFolderUnreadable:${query.orchestratorSessionId}`,
      '[SpaceSync] Failed to read the workstream shared folder',
      { error: error instanceof Error ? error.message : String(error) }
    );
    return undefined;
  }
}

export function assertContextId(value: string, message: string): string {
  if (!isContextId(value)) {
    throw new MetaError(message, { reason: 'invalid_context_id' });
  }
  return value;
}

export function getSpacesRoot(): string {
  return path.join(
    getFactoryHome(),
    getFactoryDirName(),
    SPACE_MIRROR_DIR_NAMES.spaces
  );
}

export function getSpaceLayout(
  spaceId: string,
  root = getSpacesRoot()
): SpaceLayout {
  const spaceDir = path.join(
    root,
    assertContextId(spaceId, 'Space ID must be a UUID')
  );
  const syncDir = path.join(spaceDir, '.sync');
  return {
    spaceDir,
    docsDir: path.join(spaceDir, SPACE_MIRROR_DIR_NAMES.docs),
    sessionsDir: path.join(spaceDir, SPACE_MIRROR_DIR_NAMES.sessions),
    syncDir,
    attachmentsDir: path.join(syncDir, 'attachments'),
    rejectedDir: path.join(syncDir, 'rejected'),
    revokedPath: path.join(syncDir, 'revoked.json'),
  };
}

/**
 * Where this machine keeps the space's published copy of a session's
 * transcript, or null when the space has none here: no space, a Prem space
 * (no local copy), a space whose access was revoked, or a session not
 * published to it.
 */
export function findPublishedTranscriptCopy(
  spaceId: string | undefined,
  sessionId: string
): string | null {
  if (!spaceId || !isContextId(spaceId)) return null;
  // An id names one file; one with separators would resolve outside the space.
  if (path.basename(sessionId) !== sessionId) return null;
  const { sessionsDir, revokedPath } = getSpaceLayout(spaceId);
  // Sync records a revocation before deleting the copy, and the deletion can
  // fail, so a copy left behind is not one this machine may still read.
  if (fs.existsSync(revokedPath)) return null;
  const copy = path.join(sessionsDir, `${sessionId}.jsonl`);
  return fs.existsSync(copy) ? copy : null;
}

/**
 * Classifies an absolute, already-resolved path relative to the spaces root.
 * Everything under the root is written only by sync and `droid space`.
 */
export function locateSpacesPath(
  absolutePath: string,
  root = getSpacesRoot()
): SpacesPathLocation {
  const relative = path.relative(root, absolutePath);
  if (
    relative === '' ||
    relative.startsWith('..') ||
    path.isAbsolute(relative)
  ) {
    return { kind: SpacesPathKind.Outside };
  }
  const [spaceId = '', area, ...rest] = relative.split(path.sep);
  if (area === SPACE_MIRROR_DIR_NAMES.sessions) {
    return { kind: SpacesPathKind.SessionTranscript, spaceId };
  }
  if (area === SPACE_MIRROR_DIR_NAMES.docs && rest.length > 0) {
    return { kind: SpacesPathKind.Doc, spaceId, docPath: rest.join('/') };
  }
  return { kind: SpacesPathKind.SyncInternal, spaceId };
}
