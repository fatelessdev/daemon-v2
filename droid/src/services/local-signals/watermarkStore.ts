import fs from 'fs';
import path from 'path';

import { getFactoryHome } from '@factory/runtime/cli';
import { getFactoryDirName } from '@factory/utils/environment';

import {
  setSecureDirectoryPermissionsSync,
  setSecureFilePermissions,
} from '@/utils/filePermissions';

/**
 * Local, durable home for the incremental dedup watermark: a sidecar next to
 * the per-session attachments dir (`~/.factory/sessions/<sessionId>/`), keyed by
 * sessionId alone so it needs no cwd. Persisting locally keeps dedup working
 * across restarts without a server round-trip - LocalSignals stays functional
 * even when the backend is unreachable or cloud sync is off.
 */
function watermarkPath(sessionId: string): string {
  return path.join(
    getFactoryHome(),
    getFactoryDirName(),
    'sessions',
    sessionId,
    'local-signals.json'
  );
}

/**
 * The rubric whose watermark the legacy single-value sidecar format
 * (`{ endMessageId }`) held. Only intent-completeness used the incremental
 * window before the sidecar became a per-rubric map, so a legacy file is read
 * as this rubric's watermark.
 */
const LEGACY_WATERMARK_RUBRIC_ID = 'intent_completeness';

interface WatermarkFile {
  endMessageId?: unknown;
  watermarks?: Record<string, unknown>;
}

/**
 * Reads the sidecar as a `{ rubricId: endMessageId }` map, migrating a legacy
 * single-value file into the map under {@link LEGACY_WATERMARK_RUBRIC_ID}.
 * Returns an empty map when missing/unreadable.
 */
async function readWatermarkMap(file: string): Promise<Record<string, string>> {
  try {
    const raw = await fs.promises.readFile(file, 'utf8');
    const parsed = JSON.parse(raw) as WatermarkFile;
    const map: Record<string, string> = {};
    if (parsed.watermarks) {
      for (const [rubricId, value] of Object.entries(parsed.watermarks)) {
        if (typeof value === 'string') map[rubricId] = value;
      }
    }
    if (
      typeof parsed.endMessageId === 'string' &&
      map[LEGACY_WATERMARK_RUBRIC_ID] == null
    ) {
      map[LEGACY_WATERMARK_RUBRIC_ID] = parsed.endMessageId;
    }
    return map;
  } catch {
    return {};
  }
}

/**
 * Returns the last classified `endMessageId` persisted for this session +
 * rubric, or `null` when none exists or the file is missing/unreadable.
 * Per-rubric so distinct incremental rubrics don't starve each other's dedup.
 * Best-effort: a failed read makes the caller fall back to reclassifying once.
 */
export async function readClassifiedWatermark(
  sessionId: string,
  rubricId: string
): Promise<string | null> {
  const map = await readWatermarkMap(watermarkPath(sessionId));
  return map[rubricId] ?? null;
}

/**
 * Serializes read-modify-write per sidecar file. Both incremental and
 * whole-window rubrics now persist watermarks, so a `todo_completion` (intent)
 * and a `compaction` (friction) write can land concurrently on the same file;
 * without this, their read-modify-write cycles would interleave and one
 * rubric's watermark would clobber the other's (lost update). Chaining each
 * write onto the previous one for the same file makes the cycles atomic.
 */
const writeQueuesByFile = new Map<string, Promise<unknown>>();

async function persistWatermark(
  file: string,
  rubricId: string,
  endMessageId: string
): Promise<void> {
  try {
    const dir = path.dirname(file);
    await fs.promises.mkdir(dir, { recursive: true });
    setSecureDirectoryPermissionsSync(dir);
    const watermarks = await readWatermarkMap(file);
    watermarks[rubricId] = endMessageId;
    await fs.promises.writeFile(file, `${JSON.stringify({ watermarks })}\n`);
    await setSecureFilePermissions(file);
  } catch {
    // best-effort; dedup degrades to a one-time reclassify, never fatal
  }
}

/**
 * Persists the latest classified `endMessageId` for this session + rubric.
 * Merges into any existing map (and migrates a legacy file) so one rubric's
 * write never drops another rubric's watermark, and serializes concurrent
 * writes to the same file. Best-effort: a failed write just means a possible
 * one-time reclassify after a restart, so it never throws into the
 * fire-and-forget classify path.
 */
export async function writeClassifiedWatermark(
  sessionId: string,
  rubricId: string,
  endMessageId: string
): Promise<void> {
  const file = watermarkPath(sessionId);
  const previous = writeQueuesByFile.get(file) ?? Promise.resolve();
  // A prior write's rejection must not reject this one; persistWatermark
  // already swallows its own errors, so `catch` here is just belt-and-braces.
  const run = previous
    .catch(() => undefined)
    .then(() => persistWatermark(file, rubricId, endMessageId));
  writeQueuesByFile.set(file, run);
  try {
    await run;
  } finally {
    // Drop the queue entry once this is the last write in flight, so the map
    // doesn't grow unbounded across sessions.
    if (writeQueuesByFile.get(file) === run) writeQueuesByFile.delete(file);
  }
}
