import * as fs from 'fs';
import * as path from 'path';

import {
  pauseAutomation,
  resumeAutomation,
} from '@factory/daemon-core/automations/control-plane';
import { requestAutomationRun } from '@factory/daemon-core/automations/run-request';
import {
  discoverAllAutomations,
  getAutomationsPath,
} from '@factory/droid-core/automations';
import { getFactoryHome } from '@factory/runtime/cli';
import { getFactoryDirName } from '@factory/utils/environment';

import { exitWithCode } from '@/utils/exitWithCode';

type Verb = 'pause' | 'resume' | 'run' | 'delete';

/**
 * Pause and resume write HEARTBEAT.md, which the droid daemon's poller
 * follows on its next check. Run leaves a run request the daemon's poller
 * takes at once (run-request.ts). Delete removes the folder, as the daemon's
 * DeleteAutomation does; there is no cloud record to tombstone in airgap.
 */
export async function runAutomationVerb(verb: Verb, id: string): Promise<void> {
  const home = getFactoryHome();
  try {
    switch (verb) {
      case 'pause':
      case 'resume': {
        const change = verb === 'pause' ? pauseAutomation : resumeAutomation;
        const result = await change({ id }, home);
        if (!result.success) {
          throw new Error(result.error?.message ?? `Could not ${verb} ${id}`);
        }
        break;
      }
      case 'run':
        await requestAutomationRun(await findAutomationPath(id, home));
        break;
      case 'delete': {
        const automationPath = await findAutomationPath(id, home);
        const userAutomations = path.resolve(
          getAutomationsPath(home, getFactoryDirName())
        );
        if (!path.resolve(automationPath).startsWith(userAutomations + path.sep)) {
          throw new Error('Automation path is outside the automations folder');
        }
        await fs.promises.rm(automationPath, { recursive: true, force: true });
        break;
      }
    }
    process.stdout.write(`${JSON.stringify({ success: true })}\n`);
  } catch (error) {
    process.stdout.write(
      `${JSON.stringify({
        success: false,
        error: error instanceof Error ? error.message : String(error),
      })}\n`
    );
    await exitWithCode(1);
  }
}

async function findAutomationPath(id: string, home: string): Promise<string> {
  const { automations } = await discoverAllAutomations(home);
  const automation = automations.find(
    (candidate) => candidate.id === id || candidate.config?.id === id
  );
  if (!automation) {
    throw new Error(`Automation '${id}' not found`);
  }
  return automation.path;
}
