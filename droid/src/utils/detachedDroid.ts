import { spawn, type ChildProcess } from 'child_process';
import os from 'os';

import { FactoryEnv } from '@factory/environment';
import { resolveDroidCommand } from '@factory/runtime/cli';

import { getEnv } from '@/environment';
import { stripWholeProcessSandboxBridgeEnv } from '@/sandbox/env';

/**
 * Runs `droid <subcommand>` in a process of its own that outlives this one:
 * detached and unreferenced, with no stdio, from the home directory, in
 * `env`. Callers attach their own `error` listener; a spawn failure is
 * reported only there.
 */
export function spawnDetachedDroid(
  subcommand: string,
  env: NodeJS.ProcessEnv = process.env
): ChildProcess {
  const { execPath, prefixArgs } = resolveDroidCommand(
    getEnv().env === FactoryEnv.Development
  );
  const child = spawn(execPath, [...prefixArgs, subcommand], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    cwd: os.homedir(),
    env: stripWholeProcessSandboxBridgeEnv({ ...env }),
  });
  child.unref();
  return child;
}
