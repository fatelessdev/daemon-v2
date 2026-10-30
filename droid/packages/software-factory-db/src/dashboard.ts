import * as fs from 'fs';
import * as path from 'path';

import { DASHBOARD_SNAPSHOT_FILE } from './constants';
import { readMemoryHeads } from './memory';

import type {
  DashboardSnapshot,
  SfDashboardSnapshotStore,
  WorkstreamRow,
} from './types';

/**
 * Snapshot primitives behind `droid sf dashboard-publish`: the snapshot is
 * composed here and written into the workstream's `dashboard/` directory, so
 * it ships to Conjure as part of the published static site.
 */

/** Rows per entity included in a dashboard snapshot. */
const SNAPSHOT_ROW_LIMIT = 25;

export async function buildDashboardSnapshot(options: {
  store: SfDashboardSnapshotStore;
  workstream: WorkstreamRow;
  /** Workstream directory, e.g. `~/.factory/software-factory/workstreams/<slug>`. */
  workstreamDir: string;
}): Promise<DashboardSnapshot> {
  const { store, workstream, workstreamDir } = options;
  const [stats, signals, changes, activities, events, memoryHeads] =
    await Promise.all([
      store.getStats(workstream.id),
      store.listSignals(workstream.id, { limit: SNAPSHOT_ROW_LIMIT }),
      store.listChanges(workstream.id, { limit: SNAPSHOT_ROW_LIMIT }),
      store.listActivities({
        workstreamIdOrSlug: workstream.id,
        limit: SNAPSHOT_ROW_LIMIT,
      }),
      store.listEvents(workstream.id, { limit: SNAPSHOT_ROW_LIMIT }),
      readMemoryHeads(workstreamDir),
    ]);

  // See `DashboardSnapshot.workstream`: carrying the rendered page here would
  // nest a copy of the dashboard inside itself on every publish.
  const { dashboardHtml: _renderedPage, ...workstreamForSnapshot } = workstream;

  return {
    generatedAt: new Date().toISOString(),
    workstream: workstreamForSnapshot,
    stats,
    recentSignals: signals,
    recentChanges: changes,
    recentActivities: activities,
    recentEvents: events,
    memoryHeads,
  };
}

function getDashboardSnapshotPath(directory: string): string {
  return path.join(directory, DASHBOARD_SNAPSHOT_FILE);
}

/**
 * Atomically writes the snapshot file into `directory`, creating it when
 * absent. `dashboard-publish` passes `<workstreamDir>/dashboard` so the
 * snapshot ships with the published site.
 */
export async function writeDashboardSnapshotFile(
  directory: string,
  snapshot: DashboardSnapshot
): Promise<string> {
  const snapshotPath = getDashboardSnapshotPath(directory);
  await fs.promises.mkdir(directory, { recursive: true });
  const tmpPath = `${snapshotPath}.tmp`;
  await fs.promises.writeFile(
    tmpPath,
    `${JSON.stringify(snapshot, null, 2)}\n`,
    'utf-8'
  );
  await fs.promises.rename(tmpPath, snapshotPath);
  return snapshotPath;
}
