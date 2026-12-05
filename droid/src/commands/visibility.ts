import { SlashCommandName } from '@factory/common/slash-commands';

import { REMOTE_DROID_HIDDEN_COMMANDS } from '@/commands/constants';
import { isCliSurfaceAvailable } from '@/commands/deploymentAvailability';
import { isLinkWorkFeatureEnabled } from '@/commands/linkWorkFeatureFlag';
import type {
  SlashCommand,
  SlashCommandVisibilityOptions,
} from '@/commands/types';
import { getI18n } from '@/i18n';

export function isHiddenOnRemoteDroid(commandName: string): boolean {
  return REMOTE_DROID_HIDDEN_COMMANDS.includes(commandName);
}

/** Why a command that only acts on this machine is off for a droid on `machine`. */
export function getRemoteCommandOffMessage(
  commandName: string,
  machine: string
): string {
  return getI18n().t('common:droidsView.remoteCommandOff', {
    command: commandName,
    machine,
  });
}

export function isSlashCommandVisible(
  commandName: string,
  options: SlashCommandVisibilityOptions
): boolean {
  const { factoryEnv } = options;
  if (options.isRemoteDroid && isHiddenOnRemoteDroid(commandName)) {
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
    case 'answer':
      return options.hasPendingQueuedQuestions;
    default:
      return true;
  }
}

/**
 * Commands Enter submits as typed instead of completing to the highlighted
 * menu match: the ones this chat hides, and /answer while nothing is pending.
 * /answer is then out of the menu but still runs, to say nothing is pending.
 */
export function getTypedOutHiddenCommands(
  hiddenCommands: readonly string[] | undefined,
  hasPendingQueuedQuestions: boolean
): readonly string[] | undefined {
  return hasPendingQueuedQuestions
    ? hiddenCommands
    : [...(hiddenCommands ?? []), SlashCommandName.Answer];
}

export function filterVisibleSlashCommands<
  T extends Pick<SlashCommand, 'name'>,
>(commands: T[], options: SlashCommandVisibilityOptions): T[] {
  return commands.filter((command) =>
    isSlashCommandVisible(command.name, options)
  );
}
