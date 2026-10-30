import { Argument, Command, Option } from 'commander';

import { addFlagGatedCommand } from '@/entrypoints/bootstrap/gatedCommand';
import { markLaunchPath, readResolvedPath } from '@/utils/commanderParsers';

// Machine-driven, feature-gated surface: the built-in dataset skills drive
// these subcommands and read only their JSON output, so it is not localized.
export function registerCommand(program: Command): void {
  const command = new Command('dataset')
    .description('Check and verify Harbor tasks before publishing a dataset')
    .helpOption('-h, --help', 'display help for command');
  addFlagGatedCommand(program, command, (flags) => flags.AutoEvalPipeline);

  command
    .command('check')
    .description('Statically check tasks as a commit would publish them')
    .addArgument(
      markLaunchPath(
        new Argument('<repo>', 'Dataset Git repository root'),
        readResolvedPath
      )
    )
    .option('--tasks-dir <dir>', 'Directory that holds the tasks', 'tasks')
    .option('--task <name...>', 'Tasks to check (default: every task)', [])
    .action(async (repo: string, options) => {
      const { runCheck } = await import('./run.js');
      await runCheck({ repo, tasksDir: options.tasksDir, tasks: options.task });
    });

  command
    .command('verify')
    .description(
      'Run the reference solution and an empty attempt in the hosted eval sandboxes until they pass, plus each --solution script in place of the reference'
    )
    .addArgument(
      markLaunchPath(
        new Argument('<repo>', 'Dataset Git repository root'),
        readResolvedPath
      )
    )
    .requiredOption('--task <name>', 'Task to verify')
    .option('--tasks-dir <dir>', 'Directory that holds the tasks', 'tasks')
    .addOption(
      markLaunchPath(
        new Option(
          '--solution <script...>',
          'Scripts to run as solve.sh'
        ).default([])
      )
    )
    .action(async (repo: string, options) => {
      const { runVerify } = await import('./run.js');
      await runVerify({
        repo,
        tasksDir: options.tasksDir,
        task: options.task,
        solutions: options.solution,
      });
    });
}
