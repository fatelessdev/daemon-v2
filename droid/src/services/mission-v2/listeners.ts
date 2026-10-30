import {
  SHARED_FOLDERS_COMPLIANCE_DISABLED_CODE,
  SHARED_FOLDERS_DISABLED_CODE,
} from '@factory/common/organization';
import { LISTENERS_DIRECTORY } from '@factory/common/session';
import { MetaError } from '@factory/logging/errors';
import {
  getMissionV2SpaceId,
  getListenerConfigPath,
  getListenerSlugFromConfigPath,
  parseListenerConfig,
} from '@factory/utils/session';

import { getSessionService } from '@/services/SessionService';
import { writeSharedDocument } from '@/services/space-sync/edits';
import { SharedFolderOffReason } from '@/services/space-sync/enums';
import { SharedDocWriteError } from '@/services/space-sync/errors';
import { getSpaceSyncService } from '@/services/space-sync/SpaceSyncService';
import type { SpaceSyncApi } from '@/services/space-sync/types';

import type {
  ListenerConfig,
  MissionV2SessionTagMetadata,
} from '@factory/common/session';
import type { ContextDocumentMetadata } from '@factory/droid-sdk-core/protocol/context';

const LISTENER_SLUG_MAX_LENGTH = 48;
const FALLBACK_LISTENER_SLUG = 'listener';
/** Folders another listener may claim between the listing and the write. */
const MAX_SLUG_ATTEMPTS = 5;

/** A listener's folder name: its name in lowercase kebab-case, ASCII only. */
export function slugifyListenerName(name: string): string {
  const slug = name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, LISTENER_SLUG_MAX_LENGTH)
    .replace(/^-+|-+$/g, '');
  return slug || FALLBACK_LISTENER_SLUG;
}

function nextFreeSlug(base: string, taken: ReadonlySet<string>): string {
  if (!taken.has(base)) return base;
  for (let suffix = 2; ; suffix++) {
    const candidate = `${base}-${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}

async function listLiveDocuments(
  api: SpaceSyncApi
): Promise<ContextDocumentMetadata[]> {
  const documents: ContextDocumentMetadata[] = [];
  let cursor: string | undefined;
  do {
    const page = await api.listDocuments(cursor);
    for (const document of page.items) {
      if (!document.retiredAt) documents.push(document);
    }
    cursor = page.nextCursor;
  } while (cursor);
  return documents;
}

/** The listener folder a document lives in, including folders without a config. */
function getListenerFolder(docPath: string): string | undefined {
  const [directory, slug, ...rest] = docPath.split('/');
  return directory === LISTENERS_DIRECTORY && slug && rest.length > 0
    ? slug
    : undefined;
}

/**
 * The Mission's shared space, created first when the orchestrator has none
 * yet. Listeners live in it, so without one there is nowhere to keep them.
 */
export async function requireMissionSpaceId(
  identity: MissionV2SessionTagMetadata
): Promise<string> {
  await getSpaceSyncService().prepareMissionSession(identity.missionId, {
    ignoreRetryDelay: true,
  });
  const spaceId = getMissionV2SpaceId(
    getSessionService().getCurrentSessionTags()
  );
  const offReason = getSpaceSyncService().sharedFolderOffReason(
    identity.missionId,
    spaceId
  );
  if (offReason === SharedFolderOffReason.Compliance) {
    throw new MetaError(
      "Factory's storage policy for your organization doesn't allow shared folders, and listeners are kept in the workstream's shared folder.",
      {
        missionId: identity.missionId,
        reason: SHARED_FOLDERS_COMPLIANCE_DISABLED_CODE,
      }
    );
  }
  if (offReason) {
    throw new MetaError(
      "Shared folders are turned off for your organization, and listeners are kept in the workstream's shared folder. An organization manager can turn on Store Shared Folders in Enterprise Controls.",
      { missionId: identity.missionId, reason: SHARED_FOLDERS_DISABLED_CODE }
    );
  }
  if (!spaceId) {
    throw new MetaError(
      "This workstream's shared space is not available yet, and listeners are kept in it. Try again shortly.",
      { missionId: identity.missionId, reason: 'mission_space_unavailable' }
    );
  }
  return spaceId;
}

/**
 * Publishes the starter `listeners/<slug>/listener.json` for a new
 * listener. The slug comes from the name and is unique among the space's
 * listener folders, with `-2`, `-3`, ... appended on a collision.
 */
export async function createListenerConfig({
  spaceId,
  listenerId,
  name,
  description,
}: {
  spaceId: string;
  listenerId: string;
  name: string;
  description: string;
}): Promise<{ slug: string }> {
  const context = await getSpaceSyncService().openSpaceDocuments(spaceId);
  const taken = new Set<string>();
  for (const document of await listLiveDocuments(context.api)) {
    const folder = getListenerFolder(document.path);
    if (folder) taken.add(folder);
  }
  const config: ListenerConfig = {
    listenerId,
    name,
    description,
    sources: [],
  };
  const body = `${JSON.stringify(config, null, 2)}\n`;
  const base = slugifyListenerName(name);
  for (let attempt = 0; attempt < MAX_SLUG_ATTEMPTS; attempt++) {
    const slug = nextFreeSlug(base, taken);
    try {
      await writeSharedDocument(context, {
        path: getListenerConfigPath(slug),
        body,
      });
      return { slug };
    } catch (error) {
      if (
        !(error instanceof SharedDocWriteError) ||
        error.details.reason !== 'path_exists'
      ) {
        throw error;
      }
      taken.add(slug);
    }
  }
  throw new MetaError(
    'Other listeners kept claiming the folder for this name. Try again with a different name.',
    { reason: 'listener_slug_unavailable' }
  );
}

/** The listener in the space whose configuration carries `listenerId`. */
export async function findListener(
  spaceId: string,
  listenerId: string
): Promise<{ slug: string; config: ListenerConfig } | undefined> {
  const { api } = await getSpaceSyncService().openSpaceDocuments(spaceId);
  for (const document of await listLiveDocuments(api)) {
    const slug = getListenerSlugFromConfigPath(document.path);
    if (!slug) continue;
    const config = parseListenerConfig(
      (await api.getDocument(document.id)).body
    );
    if (config?.listenerId === listenerId) return { slug, config };
  }
  return undefined;
}

/** The opening message that starts a new listener's setup. */
export function getListenerOpeningPrompt({
  listenerId,
  slug,
  name,
  goal,
}: {
  listenerId: string;
  slug: string;
  name: string;
  goal: string;
}): string {
  return [
    `You are the listener "${name}" in this workstream. Load the \`listener\` skill now and follow its setup steps.`,
    '',
    `- Listener id: ${listenerId} (your own session id)`,
    `- Slug: ${slug}`,
    `- Folder: ${LISTENERS_DIRECTORY}/${slug}/ in the workstream's shared space; ${getListenerConfigPath(slug)} is already there as a starter config.`,
    `- Goal: ${goal}`,
    '',
    'Start by interviewing the user to set the listener up.',
  ].join('\n');
}
