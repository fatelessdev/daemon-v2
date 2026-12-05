import { Command } from 'commander';

import { MetaError } from '@factory/logging/errors';

import { isArmActive } from '@/core/compressArms';
import { DROID_COMMAND_GROUPS } from '@/droid-commands/constants';
import { commanderErrors } from '@/droid-commands/output';
import type { DroidCommandGroup } from '@/droid-commands/types';
import { addFlagGatedCommand } from '@/entrypoints/bootstrap/gatedCommand';

/**
 * The command a group mounts into. A group with a flag gets a hidden,
 * flag-gated command of its own. A group without one mounts into the
 * program's command of its name, whose hooks (bootstrap included) then cover
 * the mounted subcommands; where the program has none, the group's
 * description makes it a visible command of its own.
 */
function groupCommand(program: Command, group: DroidCommandGroup): Command {
  const existing = group.flag
    ? undefined
    : program.commands.find((command) => command.name() === group.name);
  if (existing) return existing;
  if (group.description === undefined) {
    throw new MetaError(
      'A droid command group without a flag has no command to mount into',
      { value: group.name }
    );
  }
  const command = new Command(group.name)
    .description(group.description)
    .helpOption('-h, --help', 'display help for command')
    .configureOutput(commanderErrors());
  if (group.flag) {
    addFlagGatedCommand(program, command, group.flag);
    return command;
  }
  // A gate bootstraps while it checks the flag; this command has no gate,
  // so it bootstraps the same way before its commands mount, since loading
  // them may read flags.
  program.addCommand(command);
  program.hook('preSubcommand', async (_program, subcommand) => {
    if (subcommand !== command) return;
    const { bootstrapLightweight } =
      await import('@/entrypoints/bootstrap/lightweight');
    await bootstrapLightweight({ blockOnFeatureFlags: true });
  });
  return command;
}

/**
 * Register every group under `droid`. Subcommands mount only once a group is
 * dispatched, so the router never loads their schemas.
 */
export function registerDroidCommandGroups(program: Command): void {
  // A flag-gated group still registers hidden, since flags settle later.
  for (const group of DROID_COMMAND_GROUPS) {
    if (!isArmActive(group.arm)) continue;
    const command = groupCommand(program, group);
    let mounted = false;
    // Runs after the group's own preSubcommand hook: its bootstrap, or its
    // gate, which throws for a disabled group before anything loads.
    program.hook('preSubcommand', async (_program, subcommand) => {
      if (subcommand !== command || mounted) return;
      const { mountDroidCommands } = await import('@/droid-commands/commander');
      mountDroidCommands(command, await group.load(), group.subgroups);
      mounted = true;
    });
  }
}
