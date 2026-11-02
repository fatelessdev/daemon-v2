/**
 * A request to run a local automation now, left in its folder by a process
 * that is not the daemon (`droid automation run`, Daemon's Automations page).
 * The daemon's poller takes it on its next check, which a watch on the
 * automations folder brings forward, and dispatches a manual run the way the
 * dispatch RPC does.
 */

import * as fs from 'fs';
import * as path from 'path';

import { isErrnoException } from '@factory/utils/errors';

/** The request's name, under the automation's `memory/` folder. */
export const AUTOMATION_RUN_REQUEST_FILE = 'run-requested';

function requestPath(automationPath: string): string {
  return path.join(automationPath, 'memory', AUTOMATION_RUN_REQUEST_FILE);
}

/** Leaves a run request in the automation's folder. */
export async function requestAutomationRun(
  automationPath: string
): Promise<void> {
  const file = requestPath(automationPath);
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  await fs.promises.writeFile(file, new Date().toISOString());
}

/** Removes the automation's run request; whether there was one. */
export async function takeAutomationRunRequest(
  automationPath: string
): Promise<boolean> {
  try {
    await fs.promises.unlink(requestPath(automationPath));
    return true;
  } catch (error) {
    if (isErrnoException(error) && error.code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}
