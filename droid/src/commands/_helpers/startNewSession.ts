import { OperationCanceledError } from '@factory/daemon-sdk';
import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';
import { logException } from '@factory/logging';

import { StartNewSessionOptions } from '@/commands/_helpers/types';
import { CommandContext, CommandResult } from '@/commands/types';
import { MessageType } from '@/hooks/enums';
import { getI18n } from '@/i18n';
import { getPrService } from '@/services/PrService';
import { getSessionService } from '@/services/SessionService';

/**
 * What /new, /clear and a /logout that stays signed in tell the user about
 * the session they start. The part of `run` handed to `showProgress` runs
 * under the "Starting new session..." banner. Whatever `run` throws is
 * logged, unless it is a cancellation, and told to the user once.
 */
export async function withSessionStartFeedback(
  context: Pick<
    CommandContext,
    'addEphemeralSystemMessage' | 'setIsStartingNewSession'
  >,
  commandName: string,
  run: (
    showProgress: <T>(start: () => Promise<T>) => Promise<T>
  ) => Promise<void>
): Promise<void> {
  try {
    await run(async (start) => {
      context.setIsStartingNewSession?.(true);
      try {
        return await start();
      } finally {
        context.setIsStartingNewSession?.(false);
      }
    });
  } catch (error) {
    // A cancellation is not a fault: a TUI that is going away cancels the
    // start.
    if (!(error instanceof OperationCanceledError)) {
      logException(error, 'Failed to start new session command', {
        command: commandName,
      });
    }
    context.addEphemeralSystemMessage(
      getI18n().t('commands:slashMessages.errorCreatingSession'),
      {
        messageType: MessageType.SystemNotification,
        visibility: MessageVisibility.UserOnly,
      }
    );
  }
}

export async function runStartNewSessionCommand({
  context,
  commandName,
  scheduledTaskLeaveRepeatInstruction,
  preCreate,
  preserveSessionSettings,
}: StartNewSessionOptions): Promise<CommandResult> {
  const {
    addEphemeralSystemMessage,
    clearHistory,
    clearSummary,
    confirmScheduledTaskLeave,
    busyInterruptConfirmed,
    createSession,
  } = context;

  await withSessionStartFeedback(context, commandName, async (showProgress) => {
    const scheduledTaskLeaveWarning = {
      actionKey: commandName,
      repeatInstruction: scheduledTaskLeaveRepeatInstruction,
    };
    // A submit-time confirm-interrupt (§4.1) already got the user's consent to
    // stop the run and start a new session, so `busyInterruptConfirmed` folds
    // the two into one confirm: skip the scheduled-loop warning here (and below
    // in createSession) so the interrupted turn is not wasted on a command that
    // would otherwise abort on a second warning.
    const skipScheduledTaskLeaveWarning =
      Boolean(confirmScheduledTaskLeave) || Boolean(busyInterruptConfirmed);
    if (
      !busyInterruptConfirmed &&
      confirmScheduledTaskLeave &&
      !confirmScheduledTaskLeave(scheduledTaskLeaveWarning)
    ) {
      return;
    }

    // Session-end hooks and daemon session creation can take a while; the
    // banner is the user's only signal that the command is progressing and
    // not stuck. Set after the leave-confirm so a cancel never flashes it.
    const started = await showProgress(async () => {
      if (preCreate) {
        await preCreate();
      }

      await getSessionService().executeSessionEndHooks({
        reason: 'clear',
        owner: 'client',
      });

      if (createSession) {
        const replacedSessionId = getSessionService().getCurrentSessionId();
        const newSessionId = await createSession({
          skipScheduledTaskLeaveWarning,
          scheduledTaskLeaveWarning,
          preserveSessionSettings,
          startCause: replacedSessionId
            ? { source: 'clear', previousSessionId: replacedSessionId }
            : { source: 'startup' },
        });
        if (!newSessionId) {
          return false;
        }
      }
      return true;
    });
    if (!started) return;

    void getPrService().refresh();

    if (clearHistory) {
      clearHistory();
    }

    if (clearSummary) {
      clearSummary();
    }

    addEphemeralSystemMessage(
      getI18n().t('commands:slashMessages.newSessionCreated'),
      {
        messageType: MessageType.SystemNotification,
        visibility: MessageVisibility.UserOnly,
      }
    );
  });

  return { handled: true };
}
