import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';
import { logException } from '@factory/logging';

import { StartNewSessionOptions } from '@/commands/_helpers/types';
import { CommandResult } from '@/commands/types';
import { MessageType } from '@/hooks/enums';
import { getI18n } from '@/i18n';
import { getPrService } from '@/services/PrService';
import { getSessionService } from '@/services/SessionService';
import { clearTerminal } from '@/utils/clearTerminal';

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
    clearTerminal: clearInkTerminal,
    forceUIRefresh,
    confirmScheduledTaskLeave,
    busyInterruptConfirmed,
    createSession,
    setIsStartingNewSession,
  } = context;

  try {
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
      return { handled: true };
    }

    // Session-end hooks and daemon session creation can take a while; the
    // banner is the user's only signal that the command is progressing and
    // not stuck. Set after the leave-confirm so a cancel never flashes it.
    setIsStartingNewSession?.(true);
    try {
      if (preCreate) {
        await preCreate();
      }

      await getSessionService().executeSessionEndHooks({
        reason: 'clear',
        owner: 'client',
      });

      if (createSession) {
        const newSessionId = await createSession({
          skipScheduledTaskLeaveWarning,
          scheduledTaskLeaveWarning,
          preserveSessionSettings,
        });
        if (!newSessionId) {
          return { handled: true };
        }
      }
    } finally {
      setIsStartingNewSession?.(false);
    }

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

    setTimeout(() => {
      // Prefer the Ink-aware clear from the command context so Ink's
      // incremental-rendering cache is invalidated before the terminal clear.
      (clearInkTerminal ?? clearTerminal)();
      if (forceUIRefresh) {
        forceUIRefresh();
      }
    }, 50);

    return { handled: true };
  } catch (error) {
    logException(error, 'Failed to start new session command', {
      command: commandName,
    });
    addEphemeralSystemMessage(
      getI18n().t('commands:slashMessages.errorCreatingSession'),
      {
        messageType: MessageType.SystemNotification,
        visibility: MessageVisibility.UserOnly,
      }
    );
    return { handled: true };
  }
}
