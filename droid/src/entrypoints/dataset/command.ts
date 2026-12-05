import { Argument, Command, Option } from 'commander';

import { addFlagGatedCommand } from '@/entrypoints/bootstrap/gatedCommand';
import {
  markLaunchPath,
  parsePositiveInt,
  readResolvedPath,
} from '@/utils/commanderParsers';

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
      "Run each task's reference solution and an empty attempt in the hosted eval sandboxes until they pass, plus each solution script in place of the reference"
    )
    .addArgument(
      markLaunchPath(
        new Argument('<repo>', 'Dataset Git repository root'),
        readResolvedPath
      )
    )
    .option('--task <name...>', 'Tasks to verify', [])
    .option('--all', 'Verify every task')
    .option(
      '--sample <count>',
      'Verify this many tasks chosen by --seed from --task, or from every task',
      parsePositiveInt
    )
    .option('--seed <seed>', 'Seed that chooses the --sample tasks', '0')
    .option('--tasks-dir <dir>', 'Directory that holds the tasks', 'tasks')
    .addOption(
      markLaunchPath(
        new Option(
          '--solution <script...>',
          'Scripts to run as solve.sh and report; a directory runs its <task>.sh for each task'
        ).default([])
      )
    )
    .addOption(
      markLaunchPath(
        new Option(
          '--expect-pass <script...>',
          'Like --solution, but each must score 1'
        ).default([])
      )
    )
    .addOption(
      markLaunchPath(
        new Option(
          '--expect-fail <script...>',
          'Like --solution, but each must score 0'
        ).default([])
      )
    )
    .action(async (repo: string, options) => {
      const { runVerify } = await import('./run.js');
      await runVerify({
        repo,
        tasksDir: options.tasksDir,
        selection: {
          tasks: options.task,
          all: options.all,
          sample: options.sample,
          seed: options.seed,
        },
        scripts: {
          solutions: options.solution,
          expectPass: options.expectPass,
          expectFail: options.expectFail,
        },
      });
    });
}
