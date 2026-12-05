import { Command } from 'commander';

import { addFlagGatedCommand } from '@/entrypoints/bootstrap/gatedCommand';

const AUTOMATION_ARGUMENT = [
  '[automation]',
  'Automation slug or id; defaults to the automation of the run this process belongs to (FACTORY_AUTOMATION_ID)',
] as const;
const PATH_ARGUMENT = [
  '<path>',
  'File under memory/, e.g. notes.md or memory/notes.md',
] as const;

function withJson(command: Command): Command {
  return command.option('--json', 'Print JSON instead of text');
}

function withContentSource(command: Command): Command {
  return command
    .option('--content <text>', 'The text')
    .option('--content-file <file>', 'Read the text from this file')
    .option('--stdin', 'Read the text from stdin');
}

/**
 * `droid automation memory` is the shell entry to an automation's memory/
 * files for scripts a run executes and for users at a terminal. Every write
 * goes through the same edit path as the EditAutomationFiles tool and the
 * daemon: a whole-file write names the sha256 of the text it was edited
 * from and lands only while the file still has it, so a change made since
 * is never overwritten unseen. A script a run executes finds its
 * automation in the run context Execute exports.
 *
 * Exit codes: 0 applied or unchanged, 2 the edit could not apply (the
 * current content is printed), 1 any other error.
 */
function makeCommand(): Command {
  const automationCmd = new Command('automation')
    .description('Work with the automations hosted on this machine')
    .helpOption('-h, --help', 'display help for command');

  const memoryCmd = automationCmd
    .command('memory')
    .description(
      "Read and change an automation's memory/ files through the same edit path its runs use"
    );

  withJson(
    memoryCmd
      .command('list')
      .description('List the memory files and sync warnings')
      .argument(...AUTOMATION_ARGUMENT)
  ).action(async (automation: string | undefined, options) => {
    const { runList } = await import('./run.js');
    await runList(automation, options);
  });

  withJson(
    memoryCmd
      .command('read')
      .description(
        'Print a memory file (raw content, or --json with its sha256)'
      )
      .argument(...PATH_ARGUMENT)
      .argument(...AUTOMATION_ARGUMENT)
  ).action(async (path: string, automation: string | undefined, options) => {
    const { runRead } = await import('./run.js');
    await runRead(path, automation, options);
  });

  withJson(
    memoryCmd
      .command('edit')
      .description('Replace exact text in a memory file')
      .argument(...PATH_ARGUMENT)
      .argument(...AUTOMATION_ARGUMENT)
      .option(
        '--old <text>',
        'Exact text to replace (must occur once unless --all)'
      )
      .option('--new <text>', 'Replacement text (empty removes --old)')
      .option('--old-file <file>', 'Read the text to replace from this file')
      .option('--new-file <file>', 'Read the replacement text from this file')
      .option('--all', 'Replace every occurrence')
  ).action(async (path: string, automation: string | undefined, options) => {
    const { runEdit } = await import('./run.js');
    await runEdit(path, automation, options);
  });

  withJson(
    withContentSource(
      memoryCmd
        .command('write')
        .description(
          'Replace a whole memory file; the write lands only while the file still has the text it was edited from'
        )
        .argument(...PATH_ARGUMENT)
        .argument(...AUTOMATION_ARGUMENT)
    )
      .option(
        '--base-file <file>',
        'The text the new content was edited from; refused with the current content when the file changed since'
      )
      .option(
        '--base-sha256 <hex>',
        'The sha256 of the text the new content was edited from, as read --json printed it'
      )
      .option(
        '--rewrite-large-file',
        'Replace a file larger than one view (60 KiB) whole, on purpose; without it such a write is refused, since a rewrite composed from one page of the file would drop the rest'
      )
  ).action(async (path: string, automation: string | undefined, options) => {
    const { runWrite } = await import('./run.js');
    await runWrite(path, automation, options);
  });

  withJson(
    withContentSource(
      memoryCmd
        .command('append')
        .description(
          'Add text at the end of a memory file, creating it if needed'
        )
        .argument(...PATH_ARGUMENT)
        .argument(...AUTOMATION_ARGUMENT)
    )
  ).action(async (path: string, automation: string | undefined, options) => {
    const { runAppend } = await import('./run.js');
    await runAppend(path, automation, options);
  });

  withJson(
    memoryCmd
      .command('delete')
      .description(
        'Remove a memory file; the delete lands only while the file still has the text it was read as'
      )
      .argument(...PATH_ARGUMENT)
      .argument(...AUTOMATION_ARGUMENT)
      .option(
        '--base-file <file>',
        'The text the file had when it was read; refused with the current content when the file changed since'
      )
      .option(
        '--base-sha256 <hex>',
        'The sha256 of the text the file had when it was read, as read --json printed it'
      )
  ).action(async (path: string, automation: string | undefined, options) => {
    const { runDelete } = await import('./run.js');
    await runDelete(path, automation, options);
  });

  return automationCmd;
}

/** Registers `droid automation` behind the AutomationMemoryTools flag. */
export function registerCommand(program: Command): void {
  addFlagGatedCommand(
    program,
    makeCommand(),
    (flags) => flags.AutomationMemoryTools
  );
}
