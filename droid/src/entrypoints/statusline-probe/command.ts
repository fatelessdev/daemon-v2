import { Command } from 'commander';

export function makeCommand(): Command {
  return new Command('statusline-probe')
    .description(
      'Run the configured status line command once under the budget Droid enforces'
    )
    .hook('preAction', async () => {
      const { bootstrapLightweight } =
        await import('@/entrypoints/bootstrap/lightweight');
      await bootstrapLightweight();
    })
    .action(async () => {
      const { run } = await import('./run.js');
      await run();
    });
}
