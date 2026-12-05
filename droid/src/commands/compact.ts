import { RequestFailureKind } from '@factory/daemon-sdk';
import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';
import { assertNever } from '@factory/utils/errors';

import { defineCommand } from '@/commands/defineCommand';
import { CommandContext, CommandResult, SlashCommand } from '@/commands/types';
import { MessageType } from '@/hooks/enums';
import { getI18n } from '@/i18n';

import type { RequestFailure } from '@factory/daemon-sdk';

/**
 * The notice for a `/compact` or `/handoff` request that did not complete.
 * A stop prints its own notice and a teardown has nobody left to tell, so a
 * cancellation has none.
 */
export function compactionFailureNotice(
  failure: RequestFailure
): string | undefined {
  const { t } = getI18n();
  switch (failure.kind) {
    case RequestFailureKind.Cancelled:
      return undefined;
    case RequestFailureKind.Conflict:
      return t('common:compaction.alreadyRunning');
    // The droid keeps summarizing past the request deadline and its working
    // state still shows the compression, so a timeout is not a failure.
    case RequestFailureKind.TimedOut:
      return t('common:compaction.continuesInBackground');
    case RequestFailureKind.Rejected:
    case RequestFailureKind.Failed:
      return t('errors:agent.compactFailed', { detail: failure.message });
    default:
      return assertNever(failure);
  }
}

function compactionCommand(mode: 'compact' | 'handoff'): SlashCommand {
  return {
    name: mode,
    description:
      mode === 'compact'
        ? 'Compact the current session in place. Add instructions to customize the summary (alias: compress).'
        : 'Start a new session with a summary of this conversation.',
    execute: async (
      args: string[],
      context: CommandContext,
      rawArgs?: string
    ): Promise<CommandResult> => {
      if (context.showCompactConfirmation) {
        // Prefer rawArgs to avoid shell-quote operator stringification
        const joined = (rawArgs ?? args.join(' ')).trim();
        const instructions = joined.length > 0 ? joined : undefined;
        // Fold the busy-confirm (§4.1): if a submit-time confirm-interrupt already
        // got the user's consent to stop the run, skip the redundant /compact
        // confirmation and compact directly.
        context.showCompactConfirmation(instructions, {
          skipConfirm: context.busyInterruptConfirmed,
          ...(mode === 'handoff' ? { mode } : {}),
        });
        return { handled: true };
      }
      context.addEphemeralSystemMessage(
        getI18n().t('commands:slashMessages.compact.notAvailable'),
        {
          messageType: MessageType.SystemNotification,
          visibility: MessageVisibility.UserOnly,
        }
      );
      return { handled: true };
    },
  };
}

export const compactCommand = compactionCommand('compact');
export const compressCommand: SlashCommand = defineCommand({
  ...compactCommand,
  name: 'compress',
  description: 'Alias for /compact',
});
export const handoffCommand = compactionCommand('handoff');
