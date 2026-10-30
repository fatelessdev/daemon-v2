import type {
  FactoryFeatureFlag,
  FactoryFeatureFlags,
} from '@factory/common/feature-flags';
import type { Command } from 'commander';

/**
 * Adds a hidden subcommand that exists only for users with the selected flag
 * enabled. Disabled users get Commander's unknown-command error before help,
 * argument validation, or the action runs. The flag is selected lazily so
 * registering the command does not load the flag catalog.
 */
export function addFlagGatedCommand(
  program: Command,
  command: Command,
  selectFlag: (flags: typeof FactoryFeatureFlags) => FactoryFeatureFlag
): void {
  let admitted = false;
  const requireAdmission = () => {
    if (!admitted) {
      program.error(`unknown command '${command.name()}'`, {
        code: 'commander.unknownCommand',
      });
    }
  };
  // Commander dispatches `help <command>` synchronously, bypassing hooks.
  // Fail closed for that shortcut; `<command> --help` uses gated dispatch.
  command.on('beforeHelp', requireAdmission);

  // preSubcommand runs before help and argument validation.
  program.addCommand(command, { hidden: true });
  program.hook('preSubcommand', async (_parent, subcommand) => {
    if (subcommand !== command) return;
    admitted = false;
    const { bootstrapLightweight } =
      await import('@/entrypoints/bootstrap/lightweight');
    await bootstrapLightweight({ blockOnFeatureFlags: true });
    const { FactoryFeatureFlags: catalog } =
      await import('@factory/common/feature-flags');
    const { getFlag } = await import('@factory/runtime/feature-flags');
    admitted = getFlag(selectFlag(catalog)) === true;
    requireAdmission();
  });
}
