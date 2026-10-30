import { SlashCommandName } from '@factory/common/slash-commands';

import { REMOTE_DROID_HIDDEN_COMMANDS } from '@/commands/constants';
import { isCliSurfaceAvailable } from '@/commands/deploymentAvailability';
import { isLinkWorkFeatureEnabled } from '@/commands/linkWorkFeatureFlag';
import type {
  SlashCommand,
  SlashCommandVisibilityOptions,
} from '@/commands/types';
import { getI18n } from '@/i18n';
import { MachineKind } from '@/services/machines/enums';

const REMOTE_DROID_HIDDEN_COMMANDS_WITH_LOOP: readonly string[] = [
  ...REMOTE_DROID_HIDDEN_COMMANDS,
  SlashCommandName.Loop,
];

/**
 * What a droid on another machine's chat neither suggests nor runs. Loops fire
 * reliably only from a daemon running as `local`, which on a remote droid means
 * a BYOM machine; a machine of unknown kind counts as managed.
 */
export function getRemoteDroidHiddenCommands(
  machineKind?: MachineKind
): readonly string[] {
  return machineKind === MachineKind.Byom
    ? REMOTE_DROID_HIDDEN_COMMANDS
    : REMOTE_DROID_HIDDEN_COMMANDS_WITH_LOOP;
}

export function isHiddenOnRemoteDroid(
  commandName: string,
  machineKind?: MachineKind
): boolean {
  return getRemoteDroidHiddenCommands(machineKind).includes(commandName);
}

/** Why a command that only acts on this machine is off for a droid on `machine`. */
export function getRemoteCommandOffMessage(
  commandName: string,
  machine: string
): string {
  const t = getI18n().t;
  return commandName === SlashCommandName.Loop
    ? t('commands:loop.remoteUnavailable')
    : t('common:droidsView.remoteCommandOff', {
        command: commandName,
        machine,
      });
}

export function isSlashCommandVisible(
  commandName: string,
  options: SlashCommandVisibilityOptions
): boolean {
  const { factoryEnv } = options;
  if (
    options.isRemoteDroid &&
    isHiddenOnRemoteDroid(commandName, options.remoteDroidMachineKind)
  ) {
    return false;
  }

  if (!isCliSurfaceAvailable(commandName, options)) return false;

  switch (commandName) {
    case 'exit-mission':
      return options.isMissionActive;
    case 'agent-effectiveness-report':
      return options.isAgentEffectivenessReportVisible;
    case 'link-work':
      return isLinkWorkFeatureEnabled({
        isLinkWorkEnabled: options.isLinkWorkEnabled,
      });
    case 'automations':
      return !options.airgapEnabled;
    case 'settings-debug':
      return factoryEnv !== 'production';
    case 'cost':
      return options.isTokenUsageVisible;
    default:
      return true;
  }
}

export function filterVisibleSlashCommands<
  T extends Pick<SlashCommand, 'name'>,
>(commands: T[], options: SlashCommandVisibilityOptions): T[] {
  return commands.filter((command) =>
    isSlashCommandVisible(command.name, options)
  );
}
