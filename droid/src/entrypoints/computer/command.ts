import { Argument, Command } from 'commander';

import { markLaunchPath } from '@/utils/commanderParsers';

// Mirrors TRUST_PROVISIONED_REPOS_SUBCOMMAND, which the backend runs; kept as a
// literal so this startup-loaded module imports nothing beyond commander and
// the Commander helpers the router already loads.
// command.test.ts routes through the shared constant to catch drift.
const TRUST_REPOS_SUBCOMMAND = 'trust-repos';

export function makeCommand(): Command {
  const cmd = new Command('computer')
    .description('Manage Remote Control registrations')
    .helpOption('-h, --help', 'display help for command')
    .hook('preAction', async (_command, actionCommand) => {
      const { bootstrapLightweight } =
        await import('@/entrypoints/bootstrap/lightweight');
      // trust-repos only edits local settings; provisioning runs it and must
      // not wait on auth network calls.
      await bootstrapLightweight({
        skipAuth: actionCommand.name() === TRUST_REPOS_SUBCOMMAND,
        ...(['ssh', 'port-forward'].includes(actionCommand.name()) && {
          blockOnFeatureFlags: true,
        }),
      });
    });

  cmd
    .command('register')
    .description('Register this machine for Remote Control')
    .argument('[name]', 'Computer name (defaults to hostname)')
    .option(
      '-y, --yes',
      'Skip interactive prompts (auto-clear stale local config)'
    )
    .action(async (nameArg, opts) => {
      const { runRegister } = await import('./run.js');
      await runRegister(nameArg, opts);
    });

  cmd
    .command('remove')
    .description('Remove this machine from Remote Control')
    .option('-y, --yes', 'Skip confirmation prompt')
    .action(async (opts) => {
      const { runRemove } = await import('./run.js');
      await runRemove(opts);
    });

  cmd
    .command('list')
    .description('List computers registered for Remote Control')
    .action(async () => {
      const { runList } = await import('./run.js');
      await runList();
    });

  // SSH subcommand — delegates to the existing full ssh command implementation
  cmd
    .command('ssh')
    .description('Open SSH connection to a Remote Control computer')
    .argument('<computer-name>', 'Computer name to connect to')
    .option('--debug', 'Enable debug output')
    .option('--proxy', 'Run as stdio proxy (for ProxyCommand)')
    .option('--port <port>', 'Target port', '22')
    .action(async (computerName, opts) => {
      const { runSsh } = await import('./run.js');
      await runSsh(computerName, opts);
    });

  cmd
    .command('port-forward')
    .description('Forward local ports to a Remote Control computer')
    .argument('<computer-name>', 'Computer name to forward to')
    .argument(
      '<mappings...>',
      'Port mappings: LOCAL:REMOTE binds LOCAL locally (e.g. 8080:80); ' +
        'REMOTE uses the same port on both sides (e.g. 5432); ' +
        ':REMOTE picks a random free local port (e.g. :9000)'
    )
    .option('--address <addr>', 'Local address to bind', '127.0.0.1')
    .option('--debug', 'Enable debug output')
    .action(async (computerName, mappings, opts) => {
      const { runPortForward } = await import('./run.js');
      await runPortForward(computerName, mappings, opts);
    });

  // Run by managed-computer provisioning after cloning the computer's repos.
  cmd
    .command(TRUST_REPOS_SUBCOMMAND, { hidden: true })
    .description('Trust repositories cloned onto this managed computer')
    .addArgument(
      markLaunchPath(new Argument('<dirs...>', 'Repository root directories'))
    )
    .action(async (dirs: string[]) => {
      const { runTrustRepos } = await import('./run.js');
      await runTrustRepos(dirs);
    });

  return cmd;
}
