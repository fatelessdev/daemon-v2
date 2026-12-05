import * as fs from 'fs';
import * as path from 'path';

import { z } from 'zod';

import { AUTOMATION_RUN_TRIGGER_SOURCES } from '@factory/common/automations';
import { logException, logInfo, logWarn } from '@factory/logging';

import type { InFlightRunState } from './types';

const RUN_STATE_DIR = 'run-state';

/**
 * The directory under {@link RUN_STATE_DIR} that holds the per-run markers.
 * A daemon that predates concurrent runs keeps one marker per automation at
 * `run-state/<automationId>.json`, written through `<automationId>.json.tmp`,
 * and an automation is named after its folder, so one can be called
 * `daily.json`: a directory of that name would stop that daemon's marker for
 * an automation `daily` (a rename onto a directory), and its marker would
 * stop ours (a mkdir over a file). No marker or temporary file of that daemon
 * is named `runs`.
 */
const RUN_MARKERS_DIR = 'runs';

const InFlightRunStateSchema: z.ZodType<InFlightRunState> = z.object({
  automationId: z.string(),
  runId: z.string(),
  startedAt: z.string(),
  status: z.literal('in_progress'),
  triggerSource: z
    .enum([...AUTOMATION_RUN_TRIGGER_SOURCES, 'retry'])
    .optional(),
  triggerContext: z.record(z.unknown()).optional(),
});

function getRunStateDirPath(basePath: string): string {
  return path.join(basePath, '.factory', RUN_STATE_DIR);
}

function getRunMarkersDirPath(basePath: string): string {
  return path.join(getRunStateDirPath(basePath), RUN_MARKERS_DIR);
}

/**
 * One file per run, in a directory named after its automation under
 * {@link RUN_MARKERS_DIR}, so overlapping runs of an automation each keep a
 * marker. A daemon that predates concurrent runs reads only
 * `run-state/*.json` and, once it has reported a marker, removes
 * `run-state/<automationId>.json`; a per-run file in that namespace would be
 * reported again at each of its starts. In the directory it is left for the
 * next daemon that knows the layout, as a newer daemon's run session marker
 * is.
 */
export function getRunStateFilePath(
  basePath: string,
  automationId: string,
  runId: string
): string {
  return path.join(
    getRunMarkersDirPath(basePath),
    automationId,
    `${runId}.json`
  );
}

/** The one marker per automation a daemon that predates concurrent runs wrote. */
function getLegacyRunStateFilePath(
  basePath: string,
  automationId: string
): string {
  return path.join(getRunStateDirPath(basePath), `${automationId}.json`);
}

/**
 * Remove the marker of a run read back by {@link getInFlightRuns}, under
 * either name it can have been written with.
 */
export function clearInFlightRun(
  basePath: string,
  { automationId, runId }: Pick<InFlightRunState, 'automationId' | 'runId'>
): void {
  for (const stateFilePath of [
    getRunStateFilePath(basePath, automationId, runId),
    getLegacyRunStateFilePath(basePath, automationId),
  ]) {
    try {
      if (fs.existsSync(stateFilePath)) {
        fs.unlinkSync(stateFilePath);
        logInfo('[Automation] Cleared in-flight run state', {
          automationId,
          runId,
        });
      }
    } catch (err) {
      logException(err, '[Automation] Run state failed to clear state file', {
        path: stateFilePath,
      });
    }
  }
}

/** Every marker on disk: the per-run files and any legacy per-automation one. */
export function getInFlightRuns(basePath: string): InFlightRunState[] {
  const stateDir = getRunStateDirPath(basePath);

  if (!fs.existsSync(stateDir)) {
    return [];
  }

  const inFlightRuns: InFlightRunState[] = [];
  const readMarker = (filePath: string): void => {
    try {
      const content = fs.readFileSync(filePath, 'utf-8');
      const state = InFlightRunStateSchema.parse(JSON.parse(content));

      if (state.automationId && state.runId && state.startedAt) {
        inFlightRuns.push(state);
      } else {
        logWarn(
          '[Automation] Run state found invalid state file (missing fields)',
          {
            path: filePath,
          }
        );
      }
    } catch (err) {
      logWarn('[Automation] Run state failed to parse state file', {
        path: filePath,
        errorMessage: err instanceof Error ? err.message : String(err),
      });
    }
  };
  // A directory that cannot be listed loses only its own markers; the ones
  // in every other directory are still recovered.
  const listEntries = (dir: string): fs.Dirent[] => {
    try {
      return fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      logException(
        err,
        '[Automation] Run state failed to read state directory',
        {
          path: dir,
        }
      );
      return [];
    }
  };
  const readMarkersIn = (dir: string): void => {
    for (const entry of listEntries(dir)) {
      if (!entry.isDirectory() && entry.name.endsWith('.json')) {
        readMarker(path.join(dir, entry.name));
      }
    }
  };

  readMarkersIn(stateDir);
  const runMarkersDir = getRunMarkersDirPath(basePath);
  if (fs.existsSync(runMarkersDir)) {
    for (const entry of listEntries(runMarkersDir)) {
      if (entry.isDirectory()) {
        readMarkersIn(path.join(runMarkersDir, entry.name));
      }
    }
  }

  return inFlightRuns;
}
