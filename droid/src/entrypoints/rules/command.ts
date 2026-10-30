import { Command, Option } from 'commander';

import { markLaunchPath } from '@/utils/commanderParsers';

export function makeCommand(): Command {
  const rulesCmd = new Command('rules')
    .description('Inspect Execute-command permission rules')
    .helpOption('-h, --help', 'display help for command')
    .hook('preAction', async () => {
      const { bootstrapLightweight } =
        await import('@/entrypoints/bootstrap/lightweight');
      await bootstrapLightweight();
    });

  rulesCmd
    .command('check')
    .description(
      'Validate permission rules, run self-tests, and optionally preview a command'
    )
    .addOption(
      markLaunchPath(
        new Option(
          '--file <path>',
          'Check a {version, rules} object or rule array alone, not settings.json (no built-ins or settings)'
        )
      )
    )
    .option(
      '--command <shell-command>',
      'Preview a policy decision without executing the command'
    )
    .option('--json', 'Print the report as a single JSON object')
    .addHelpText(
      'after',
      `
Examples:
  droid rules check
  droid rules check --command 'gh pr view 123'
  droid rules check --file rules.json --command 'gh pr view 123' --json

Preview covers command policy only, not hooks, autonomy, or session approvals.
A block decision is a successful preview (exit 0); invalid rules exit 1.
`
    )
    .action(async (options) => {
      const { runCheck } = await import('./run.js');
      await runCheck(options);
    });

  return rulesCmd;
}
