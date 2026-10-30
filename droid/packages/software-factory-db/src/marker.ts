/**
 * Workstream directory identity marker. Workstream directories are keyed by
 * slug on disk, but slugs are only unique among live rows (and reusable
 * after soft delete), so every consumer that reads or deletes a directory
 * verifies it against the workstream id stamped in the marker file.
 */

import * as fs from 'fs';
import * as path from 'path';

import { SOFTWARE_FACTORY_WORKSTREAM_MARKER_FILE } from '@factory/common/software-factory';
import { logWarn } from '@factory/logging';

import type { WorkstreamDirMarker } from './types';

function getMarkerPath(workstreamDir: string): string {
  return path.join(workstreamDir, SOFTWARE_FACTORY_WORKSTREAM_MARKER_FILE);
}

/** Returns undefined for missing, unreadable, or malformed marker files. */
export function readWorkstreamDirMarker(
  workstreamDir: string
): WorkstreamDirMarker | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(getMarkerPath(workstreamDir), 'utf-8');
  } catch (error) {
    const isMissing =
      error instanceof Error && 'code' in error && error.code === 'ENOENT';
    if (!isMissing) {
      logWarn('Failed to read workstream directory marker');
    }
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      parsed !== null &&
      typeof parsed === 'object' &&
      'workstreamId' in parsed &&
      typeof parsed.workstreamId === 'string' &&
      parsed.workstreamId !== ''
    ) {
      return {
        workstreamId: parsed.workstreamId,
        slug:
          'slug' in parsed && typeof parsed.slug === 'string'
            ? parsed.slug
            : '',
      };
    }
  } catch (error) {
    logWarn('Failed to parse workstream directory marker', {
      errorName: error instanceof Error ? error.name : 'unknown',
    });
    return undefined;
  }
  return undefined;
}

// Used by ensureWorkstreamDirOwnership and test fixtures.
export function writeWorkstreamDirMarker(
  workstreamDir: string,
  marker: WorkstreamDirMarker
): void {
  fs.mkdirSync(workstreamDir, { recursive: true });
  fs.writeFileSync(
    getMarkerPath(workstreamDir),
    `${JSON.stringify(marker, null, 2)}\n`,
    'utf-8'
  );
}

/**
 * Verifies that `workstreamDir` belongs to the given workstream, adopting
 * unmarked directories by stamping them (directories predate the marker).
 * A missing directory is a match: there is nothing to conflict with, and no
 * directory is created. `adopted` means an unmarked existing directory was
 * stamped; callers should emit a health warning so operators are alerted to
 * possible cross-workstream data exposure during slug reuse. `mismatch` means
 * the directory is owned by a different workstream id (typically a deleted
 * workstream whose slug was reused) and must not be used or deleted on this
 * workstream's behalf.
 */
export function ensureWorkstreamDirOwnership(
  workstreamDir: string,
  marker: WorkstreamDirMarker
): 'match' | 'mismatch' | 'adopted' {
  if (!fs.existsSync(workstreamDir)) {
    return 'match';
  }
  const existing = readWorkstreamDirMarker(workstreamDir);
  if (existing === undefined) {
    writeWorkstreamDirMarker(workstreamDir, marker);
    return 'adopted';
  }
  return existing.workstreamId === marker.workstreamId ? 'match' : 'mismatch';
}
