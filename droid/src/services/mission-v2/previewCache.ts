import fs from 'fs';
import path from 'path';

import { logWarn } from '@factory/logging';
import { getFactoryHomeOperationalPath } from '@factory/runtime/cli/home';
import {
  loadJsonFileWithBackup,
  saveJsonFileAtomic,
} from '@factory/runtime/json-store';

import { MISSION_PREVIEW_CACHE_MAX_AGE_MS } from '@/services/mission-v2/constants';
import {
  MissionPreviewCacheEntrySchema,
  MissionPreviewCacheFileSchema,
} from '@/services/mission-v2/schemas';
import type { MissionPreviewCacheEntry } from '@/services/mission-v2/types';

import type { z } from 'zod';

const MISSION_PREVIEW_CACHE_VERSION = 1;

/** How often saving deletes stale missions' files. */
const MISSION_PREVIEW_PRUNE_INTERVAL_MS = 24 * 60 * 60_000;

/** Mission ids are session ids; anything else never names a file. */
const SAFE_MISSION_ID = /^[\w-]+$/u;

type MissionPreviewCacheFile = z.infer<typeof MissionPreviewCacheFileSchema>;

const isMissionPreviewCacheFile = (
  data: unknown
): data is MissionPreviewCacheFile => {
  const parsed = MissionPreviewCacheFileSchema.safeParse(data);
  return (
    parsed.success && parsed.data.version === MISSION_PREVIEW_CACHE_VERSION
  );
};

const emptyCacheFile = (): MissionPreviewCacheFile => ({
  version: MISSION_PREVIEW_CACHE_VERSION,
  previews: {},
});

function getCachePaths(
  missionId: string
): { storePath: string; backupPath: string } | null {
  if (!SAFE_MISSION_ID.test(missionId)) return null;
  const storePath = getFactoryHomeOperationalPath(
    'cache',
    'mission-previews',
    `${missionId}.json`
  );
  return { storePath, backupPath: `${storePath}.bak` };
}

/**
 * The agents' previews this machine stored for a mission, by session id,
 * each with the activity it was read at. Empty when none were stored or the
 * file can't be read; an unreadable preview is skipped on its own.
 */
export function loadMissionPreviews(
  missionId: string
): ReadonlyMap<string, MissionPreviewCacheEntry> {
  const paths = getCachePaths(missionId);
  if (!paths) return new Map();
  const file = loadJsonFileWithBackup(
    paths.storePath,
    paths.backupPath,
    isMissionPreviewCacheFile,
    emptyCacheFile
  );
  const previews = new Map<string, MissionPreviewCacheEntry>();
  let skippedCount = 0;
  for (const [sessionId, entry] of Object.entries(file.previews)) {
    const parsed = MissionPreviewCacheEntrySchema.safeParse(entry);
    if (parsed.success) previews.set(sessionId, parsed.data);
    else skippedCount += 1;
  }
  if (skippedCount > 0) {
    logWarn('[MissionPreviews] Skipped unreadable stored previews', {
      skippedCount,
    });
  }
  return previews;
}

let prunedAt = Number.NEGATIVE_INFINITY;

/**
 * Deletes the files of missions whose previews haven't changed in
 * {@link MISSION_PREVIEW_CACHE_MAX_AGE_MS}, with their backups and the
 * unreadable copies the store moves aside.
 */
function pruneStaleMissionPreviews(dir: string): void {
  const now = Date.now();
  if (now - prunedAt < MISSION_PREVIEW_PRUNE_INTERVAL_MS) return;
  prunedAt = now;
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    logWarn('[MissionPreviews] Could not list stored previews', {
      cause: error,
    });
    return;
  }
  const oldest = now - MISSION_PREVIEW_CACHE_MAX_AGE_MS;
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      if (fs.statSync(file).mtimeMs < oldest) fs.unlinkSync(file);
    } catch (error) {
      logWarn('[MissionPreviews] Could not delete stale stored previews', {
        cause: error,
      });
    }
  }
}

/**
 * Replaces a mission's stored previews. The file is written whole through a
 * temporary file, readable by this user only. Missions left untouched for a
 * month are deleted on the way, once a day.
 */
export function saveMissionPreviews(
  missionId: string,
  previews: ReadonlyMap<string, MissionPreviewCacheEntry>
): void {
  const paths = getCachePaths(missionId);
  if (!paths) return;
  saveJsonFileAtomic(paths.storePath, paths.backupPath, {
    version: MISSION_PREVIEW_CACHE_VERSION,
    previews: Object.fromEntries(previews),
  });
  pruneStaleMissionPreviews(path.dirname(paths.storePath));
}
