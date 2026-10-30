import * as fs from 'fs';
import * as path from 'path';

import { z } from 'zod';

import { AUTOMATION_RUN_TRIGGER_SOURCES } from '@factory/common/automations';
import { logException, logInfo, logWarn } from '@factory/logging';

import type { InFlightRunState } from './types';

const RUN_STATE_DIR = 'run-state';

export const InFlightRunStateSchema: z.ZodType<InFlightRunState> = z.object({
  automationId: z.string(),
  runId: z.string(),
  startedAt: z.string(),
  status: z.literal('in_progress'),
  triggerSource: z
    .enum([...AUTOMATION_RUN_TRIGGER_SOURCES, 'retry'])
    .optional(),
  triggerContext: z.record(z.unknown()).optional(),
});

export function getRunStateDirPath(basePath: string): string {
  return path.join(basePath, '.factory', RUN_STATE_DIR);
}

export function getRunStateFilePath(
  basePath: string,
  automationId: string
): string {
  return path.join(getRunStateDirPath(basePath), `${automationId}.json`);
}

export function clearInFlightRun(basePath: string, automationId: string): void {
  const stateFilePath = getRunStateFilePath(basePath, automationId);

  try {
    if (fs.existsSync(stateFilePath)) {
      fs.unlinkSync(stateFilePath);
      logInfo('[Automation] Cleared in-flight run state', { automationId });
    }
  } catch (err) {
    logException(err, '[Automation] Run state failed to clear state file', {
      path: stateFilePath,
    });
  }
}

export function getInFlightRuns(basePath: string): InFlightRunState[] {
  const stateDir = getRunStateDirPath(basePath);

  if (!fs.existsSync(stateDir)) {
    return [];
  }

  const inFlightRuns: InFlightRunState[] = [];

  try {
    const files = fs.readdirSync(stateDir);

    for (const file of files) {
      if (!file.endsWith('.json')) {
        continue;
      }

      const filePath = path.join(stateDir, file);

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
    }
  } catch (err) {
    logException(err, '[Automation] Run state failed to read state directory', {
      path: stateDir,
    });
  }

  return inFlightRuns;
}
