import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';

import { CLI_HOSTED_ONLY_COMMANDS } from '@/commands/constants';
import type {
  CliDeploymentConfigSource,
  CommandContext,
} from '@/commands/types';
import { MessageType } from '@/hooks/enums';
import { getI18n } from '@/i18n';

/** Embedded Factory-hosted actions do not reserve any slash-command names. */
export function isCliHostedActionAvailable(
  configSource: CliDeploymentConfigSource
): boolean {
  const config =
    typeof configSource === 'function' ? configSource() : configSource;
  return config.deployment?.kind !== 'customer-prem' && !config.airgapEnabled;
}

export function isCliSurfaceAvailable(
  surface: string,
  config: CliDeploymentConfigSource
): boolean {
  return (
    // Native and custom handlers own their configuration failures, including
    // customer /account's unavailable pane. Do not load configuration for nonmembers.
    !CLI_HOSTED_ONLY_COMMANDS.has(surface.toLowerCase()) ||
    isCliHostedActionAvailable(config)
  );
}

function rejectUnavailableSurface(
  available: boolean,
  addMessage: CommandContext['addEphemeralSystemMessage']
): boolean {
  if (available) return false;
  addMessage(getI18n().t('commands:slashMessages.unavailableForDeployment'), {
    messageType: MessageType.SystemNotification,
    visibility: MessageVisibility.UserOnly,
  });
  return true;
}

/** Keep disabled builtins recognized, without running them or the agent. */
export function rejectUnsupportedCliSurface(
  surface: string,
  config: CliDeploymentConfigSource,
  addMessage: CommandContext['addEphemeralSystemMessage']
): boolean {
  return rejectUnavailableSurface(
    isCliSurfaceAvailable(surface, config),
    addMessage
  );
}

export function rejectUnsupportedCliHostedAction(
  config: CliDeploymentConfigSource,
  addMessage: CommandContext['addEphemeralSystemMessage']
): boolean {
  return rejectUnavailableSurface(
    isCliHostedActionAvailable(config),
    addMessage
  );
}
