import fs from 'fs/promises';
import path from 'path';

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

// ---------------------------------------------------------------------------
// Daemon (Hackbot v8 ADR-0018): 100% offline local-disk listeners for airgap
// ---------------------------------------------------------------------------

/** Local-disk listeners root for an airgapped workstream. */
export function getLocalListenersRoot(cwd: string): string {
  return path.join(path.resolve(cwd), LISTENERS_DIRECTORY);
}

/**
 * Publishes the starter local-disk listener files under
 * `<cwd>/listeners/<slug>/` (`listener.json`, `poll.py`, `triage.md`,
 * `state/cursor.json`) with zero network or SpaceSyncService calls.
 */
export async function createLocalListenerConfig({
  cwd,
  listenerId,
  name,
  description,
}: {
  cwd: string;
  listenerId: string;
  name: string;
  description: string;
}): Promise<{ slug: string; dir: string }> {
  const root = getLocalListenersRoot(cwd);
  await fs.mkdir(root, { recursive: true });
  const taken = new Set<string>();
  try {
    for (const entry of await fs.readdir(root, { withFileTypes: true })) {
      if (entry.isDirectory()) taken.add(entry.name);
    }
  } catch {
    // Empty root.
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
    const dir = path.join(root, slug);
    try {
      await fs.mkdir(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') {
        taken.add(slug);
        continue;
      }
      throw error;
    }
    const stateDir = path.join(dir, 'state');
    await fs.mkdir(stateDir, { recursive: true });
    await Promise.all([
      fs.writeFile(path.join(dir, 'listener.json'), body, 'utf8'),
      fs.writeFile(
        path.join(dir, 'poll.py'),
        '#!/usr/bin/env python3\n"""Local Hackbot listener poller stub."""\nimport json, sys\nprint(json.dumps({"items": []}))\n',
        { encoding: 'utf8', mode: 0o755 }
      ),
      fs.writeFile(
        path.join(dir, 'triage.md'),
        `# Listener Triage: ${name}\n\nGoal: ${description}\n`,
        'utf8'
      ),
      fs.writeFile(path.join(stateDir, 'cursor.json'), '{}\n', 'utf8'),
    ]);
    return { slug, dir };
  }
  throw new MetaError(
    'Other local listeners kept claiming the folder for this name. Try again with a different name.',
    { reason: 'listener_slug_unavailable' }
  );
}

/** Finds a local-disk listener under `<cwd>/listeners/<slug>/listener.json`. */
export async function findLocalListener(
  cwd: string,
  listenerId: string
): Promise<{ slug: string; config: ListenerConfig; dir: string } | undefined> {
  const root = getLocalListenersRoot(cwd);
  let entries: Array<{ name: string; isDirectory(): boolean }>;
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return undefined;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(root, entry.name);
    try {
      const raw = await fs.readFile(path.join(dir, 'listener.json'), 'utf8');
      const config = parseListenerConfig(raw);
      if (config?.listenerId === listenerId) {
        return { slug: entry.name, config, dir };
      }
    } catch {
      continue;
    }
  }
  return undefined;
}

/** Headless opening message for a local-disk airgap listener (never interviews a human). */
export function getLocalListenerOpeningPrompt({
  listenerId,
  slug,
  name,
  goal,
  dir,
}: {
  listenerId: string;
  slug: string;
  name: string;
  goal: string;
  dir: string;
}): string {
  return [
    `You are the local listener "${name}" in this airgapped workstream.`,
    '',
    `- Listener id: ${listenerId} (your own session id)`,
    `- Slug: ${slug}`,
    `- Local folder: ${dir} (contains listener.json, poll.py, triage.md, and state/cursor.json)`,
    `- Goal: ${goal}`,
    '',
    'This run is headless. Configure poll.py, triage.md, and state/cursor.json locally and report new items to the orchestrator with SendMessage.',
  ].join('\n');
}
