import { Command } from 'commander';

/**
 * `droid automation <verb> <id>`: what /automations does to one local
 * automation, from outside a session (Daemon's Automations page). Prints one
 * JSON line, `{"success":true}` or `{"success":false,"error":"..."}`.
 */
export function makeCommand(): Command {
  const automationCmd = new Command('automation')
    .description('Pause, resume, run or delete a local automation')
    .helpOption('-h, --help', 'display help for command')
    .hook('preAction', async () => {
      const { bootstrapLightweight } =
        await import('@/entrypoints/bootstrap/lightweight');
      await bootstrapLightweight();
    });

  const verbs = [
    ['pause', 'Pause its schedule'],
    ['resume', 'Resume its schedule'],
    ['run', 'Run it now on the droid daemon'],
    ['delete', 'Delete it and its files'],
  ] as const;
  for (const [verb, description] of verbs) {
    automationCmd
      .command(verb)
      .description(description)
      .argument('<id>', 'Automation id (its folder name) or UUID')
      .action(async (id: string) => {
        const { runAutomationVerb } = await import('./run.js');
        await runAutomationVerb(verb, id);
      });
  }

  return automationCmd;
}
