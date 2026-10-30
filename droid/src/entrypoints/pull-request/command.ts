import { Command } from 'commander';

/**
 * Hidden, machine-readable pull-request workflows used by internal droid
 * sessions.
 */
export function makeCommand(): Command {
  const command = new Command('pull-request')
    .description('Run internal pull-request workflows')
    .hook('preAction', async (_command, actionCommand) => {
      const { bootstrapLightweight } =
        await import('@/entrypoints/bootstrap/lightweight');
      // Keep machine-readable output clean, but do not authenticate local checks.
      await bootstrapLightweight({
        skipAuth: actionCommand.name() === 'manifest-validate',
      });
    });

  command
    .command('manifest-begin')
    .requiredOption('--url <url>', 'Pull request URL')
    .requiredOption('--session-id <sessionId>', 'Generation session ID')
    .option('--base-sha <sha>', 'Expected merge-base SHA')
    .option('--head-sha <sha>', 'Expected head SHA')
    .action(async (options) => {
      const { runManifestBegin } = await import('./run.js');
      await runManifestBegin(options);
    });

  command
    .command('manifest-validate')
    .description('Validate manifest JSON from stdin against local Git changes')
    .action(async () => {
      const { runManifestValidate } = await import('./run.js');
      await runManifestValidate();
    });

  command
    .command('manifest-submit')
    .requiredOption('--session-id <sessionId>', 'Generation session ID')
    .requiredOption('--lease-id <leaseId>', 'Generation lease ID')
    .action(async (options) => {
      const { runManifestSubmit } = await import('./run.js');
      await runManifestSubmit(options);
    });

  command
    .command('manifest-read')
    .description(
      "Print a pull request's walkthrough as its review page shows it"
    )
    .requiredOption('--url <url>', 'Pull request URL')
    .option('--layer <number>', 'Layer number as the review page shows it')
    .action(async (options) => {
      const { runManifestRead } = await import('./run.js');
      await runManifestRead(options);
    });

  command
    .command('manifest-release')
    .requiredOption('--url <url>', 'Pull request URL')
    .requiredOption('--session-id <sessionId>', 'Generation session ID')
    .requiredOption('--lease-id <leaseId>', 'Generation lease ID')
    .option('--base-sha <sha>', 'Leased merge-base SHA')
    .option('--head-sha <sha>', 'Leased head SHA')
    .action(async (options) => {
      const { runManifestRelease } = await import('./run.js');
      await runManifestRelease(options);
    });

  return command;
}
