import { Command, CommanderError, Option } from 'commander';

import { addFlagGatedCommand } from '@/entrypoints/bootstrap/gatedCommand';
import { ImportExitCode } from '@/entrypoints/import/enums';
import type {
  ImportFilterCommandOptions,
  ImportRemoveCommandOptions,
  ImportRunCommandOptions,
  ImportStatusCommandOptions,
} from '@/entrypoints/import/types';
import {
  markLaunchPath,
  readKeyedHomePath,
  readResolvedHomePath,
} from '@/utils/commanderParsers';

function collect(value: string, previous: string[]): string[] {
  return previous.concat(value);
}

// Commander exits with 1 on its own usage errors; this command promises 2.
// Help keeps its 0.
function exitWithUsageCode(error: CommanderError): never {
  if (error.exitCode === 0) throw error;
  throw new CommanderError(ImportExitCode.Usage, error.code, error.message);
}

function addFilterOptions(command: Command): Command {
  return command
    .option(
      '--source <sources>',
      'Sources to import from, comma-separated: claude-code, codex, cursor (default: all); the other sources are still read to recognise copies of their sessions'
    )
    .option(
      '--since <since>',
      'Sessions active in the last <N>d days or since a date YYYY-MM-DD (defaults to the import window of the last 30 days)'
    )
    .addOption(
      markLaunchPath(
        new Option(
          '--project <path>',
          'Only sessions whose folder is this folder or lies below it'
        ),
        readResolvedHomePath
      )
    )
    .addOption(
      markLaunchPath(
        new Option(
          '--root <source=path>',
          'Also read this folder for a source; repeatable'
        )
          .argParser(collect)
          .default([]),
        readKeyedHomePath
      )
    )
    .option('--json', 'Print one JSON document when the command ends');
}

/**
 * `droid import` imports Claude Code, Codex and Cursor sessions in its own
 * process. Its output is fixed English while the command is hidden.
 */
function makeCommand(): Command {
  const importCmd = new Command('import')
    .description('Import sessions from Claude Code, Codex and Cursor')
    .helpOption('-h, --help', 'display help for command')
    .exitOverride(exitWithUsageCode);

  addFilterOptions(
    importCmd
      .command('scan')
      .description(
        'List the sessions each source has and the ones a run would import'
      )
  ).action(async (_options, command: Command) => {
    const { runScan } = await import('./run.js');
    await runScan(command.opts<ImportFilterCommandOptions>());
  });

  addFilterOptions(
    importCmd
      .command('run')
      .description(
        "Import sessions; without selection flags, the newest 50 new sessions per source from the last 30 days plus every newer one active since that source's last import, or, with --since, every such session active in that window; at most 1,000, leaving out automated runs, helpers, archived sessions and SSH mirrors"
      )
  )
    .option(
      '--all',
      'Every session in the window except automated runs and helpers, which count once archived; newest first, at most 1,000'
    )
    .option(
      '--session <source:id>',
      'Exactly this session; repeatable',
      collect,
      []
    )
    .option(
      '--include-removed',
      'Re-import previously removed sessions named by --session'
    )
    .option(
      '--replace-rewritten',
      'Replace imports for sessions named by --session whose source history was rewritten; the terminal cannot tell whether an imported session is open, so it refuses the replacement: replace it in the Factory app'
    )
    .option(
      '--continue <importId>',
      'Import the next 1,000 sessions of an earlier run'
    )
    .option(
      '--resume <importId>',
      'Import the unfinished sessions of an interrupted or cancelled run'
    )
    .option('--dry-run', 'Print the plan and stop')
    .option('--yes', 'Import without asking for confirmation')
    .action(async (_options, command: Command) => {
      const { runRun } = await import('./run.js');
      await runRun(command.opts<ImportRunCommandOptions>());
    });

  importCmd
    .command('status')
    .description(
      'Show running, interrupted and recent runs, or one run and its results'
    )
    .argument('[importId]', 'The run to show')
    .option('--json', 'Print one JSON document when the command ends')
    .action(
      async (importId: string | undefined, _options, command: Command) => {
        const { runStatus } = await import('./run.js');
        await runStatus(importId, command.opts<ImportStatusCommandOptions>());
      }
    );

  importCmd
    .command('remove')
    .description(
      'Remove what a run imported; its sessions are kept, since the terminal cannot tell which are open'
    )
    .argument('<importId>', 'The run to remove')
    .option('--yes', 'Skip the confirmation')
    .option('--json', 'Print one JSON document when the command ends')
    .action(async (importId: string, _options, command: Command) => {
      const { runRemove } = await import('./run.js');
      await runRemove(importId, command.opts<ImportRemoveCommandOptions>());
    });

  return importCmd;
}

/** Registers `droid import` behind the External Import flag. */
export function registerCommand(program: Command): void {
  addFlagGatedCommand(program, makeCommand(), (flags) => flags.ExternalImport);
}
