import { join } from 'node:path';

import { Command, Option } from 'commander';

import { parseFactoryEnv } from '@factory/environment';
import { FACTORY_ENV_DIRS } from '@factory/environment/constants';
import {
  ResponseError400BadRequest,
  ResponseError403Forbidden,
} from '@factory/logging/errors';
import { getFactoryHome } from '@factory/runtime/cli/home';

import {
  resolveAirgapEnabled,
  resolveCliEnvironment,
} from '@/environmentResolution';
import { getOwnedProcessHost } from '@/runtime/agent/OwnedProcessHost';
import {
  DROID_SANDBOXED_ENV,
  DROID_WHOLE_PROCESS_SANDBOX_CONTROL_FD_ENV,
  DROID_WHOLE_PROCESS_SANDBOX_GUARD_PATH_ENV,
} from '@/sandbox/constants';
import { loadCliDotenv } from '@/utils/cliDotenv';

/** Offline selection: no authentication, bootstrap, or application services. */
function makeCommand(): Command {
  const command = new Command('deployment')
    .exitOverride()
    .description(
      'Select the authentication deployment for newly started processes'
    );
  command
    .command('set')
    .description('Save a local deployment selection without signing in')
    .addOption(
      new Option(
        '--private-origin <origin>',
        'Use this Factory Private origin'
      ).conflicts('factory')
    )
    .addOption(new Option('--factory', 'Use Factory-managed authentication'))
    .action(async (options: { privateOrigin?: string; factory?: boolean }) => {
      if (
        (options.privateOrigin !== undefined) ===
        (options.factory === true)
      ) {
        throw new ResponseError400BadRequest(
          'Choose exactly one of --private-origin or --factory.'
        );
      }
      const source = getOwnedProcessHost().env();
      if (resolveAirgapEnabled(source)) {
        throw new ResponseError403Forbidden(
          'Deployment selection cannot be changed in airgap mode.'
        );
      }
      if (
        source[DROID_SANDBOXED_ENV] === '1' ||
        source[DROID_WHOLE_PROCESS_SANDBOX_CONTROL_FD_ENV] !== undefined ||
        source[DROID_WHOLE_PROCESS_SANDBOX_GUARD_PATH_ENV] !== undefined
      ) {
        throw new ResponseError403Forbidden(
          'Deployment selection cannot be changed inside a sandbox.'
        );
      }
      loadCliDotenv();
      const { AuthDeploymentSelectionStore } =
        await import('@factory/runtime/auth/deployment/selection');
      const baseDir = join(
        getFactoryHome(),
        FACTORY_ENV_DIRS[
          parseFactoryEnv(
            resolveCliEnvironment({ source: getOwnedProcessHost().env() })
              .factoryEnv
          )
        ]
      );
      await new AuthDeploymentSelectionStore({ baseDir }).save({
        deployment:
          options.privateOrigin !== undefined
            ? { kind: 'customer-prem', origin: options.privateOrigin }
            : { kind: 'factory' },
      });
      process.stdout.write(
        'Deployment saved. Restart Droid, desktop, daemons, and workers to use it. Saved credentials are unchanged.\n'
      );
    });
  return command;
}

/** The process entrypoint calls this only for the exact top-level command. */
export async function runDeploymentCommand(argv: string[]): Promise<number> {
  const command = new Command('droid');
  command.addCommand(makeCommand());
  command.exitOverride();
  try {
    await command.parseAsync(argv);
    return 0;
  } catch (error) {
    if (
      error instanceof Error &&
      'exitCode' in error &&
      typeof error.exitCode === 'number'
    ) {
      return error.exitCode === 0 ? 0 : 1;
    }
    process.stderr.write(
      `${error instanceof Error ? error.message : 'Could not save the deployment selection.'}\n`
    );
    return 1;
  }
}
