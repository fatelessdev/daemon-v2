import { Command } from 'commander';

export function makeCommand(): Command {
  // `--run-id` is unused. It stays an option because the triage script
  // passes it, for the droids that require it.
  return new Command('record-triage-input')
    .description(
      'Report consumed-message count for a triage run (Software Factory SIGNAL metric)'
    )
    .requiredOption('--automation-id <id>', 'Triage automation id')
    .option(
      '--run-id <id>',
      'Ignored: the report is for the session the command runs in'
    )
    .requiredOption('--messages-consumed <n>', 'Raw messages consumed')
    .option(
      '--occurred-at <ms>',
      'Run timestamp in epoch milliseconds (default: now)'
    )
    .hook('preAction', async () => {
      const { bootstrapLightweight } =
        await import('@/entrypoints/bootstrap/lightweight');
      await bootstrapLightweight();
    })
    .action(async (options) => {
      const { run } = await import('./run.js');
      await run(options);
    });
}
