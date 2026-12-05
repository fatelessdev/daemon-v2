import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';
import { logException } from '@factory/logging';
import { isSessionIndexDiskFull } from '@factory/runtime/session-index';

import { findBackendSession, toSessionId } from '@/api/sessions';
import { defineCommand } from '@/commands/defineCommand';
import { CommandContext, CommandResult, SlashCommand } from '@/commands/types';
import { MessageType } from '@/hooks/enums';
import { getI18n } from '@/i18n';
import { locateRemoteSessions } from '@/services/machines/locate';
import { getSessionService } from '@/services/SessionService';

function notify(context: CommandContext, content: string): void {
  context.addEphemeralSystemMessage(content, {
    messageType: MessageType.SystemNotification,
    visibility: MessageVisibility.UserOnly,
  });
}

/**
 * Opens a session named by id or session link, here or on the machine that
 * runs it. The lookup spans every project folder, unlike the picker, which
 * caps sessions from other folders.
 */
async function resumeSessionByReference(
  reference: string,
  context: CommandContext
): Promise<CommandResult> {
  if (!context.resumeSession) {
    notify(
      context,
      getI18n().t('commands:slashMessages.sessionSelectorNotAvailable')
    );
    return { handled: true };
  }

  const sessionId = toSessionId(reference);
  const session = await getSessionService().findSession(sessionId);
  if (session) {
    context.resumeSession(session);
    return { handled: true };
  }
  const row = await findBackendSession(sessionId);
  const [placed] = row ? await locateRemoteSessions([row]) : [];
  if (placed?.kind === 'remote') {
    context.resumeSession({ id: sessionId, elsewhere: placed });
    return { handled: true };
  }
  notify(
    context,
    getI18n().t(
      placed
        ? 'errors:agent.sessionOnUnreachableMachine'
        : 'errors:agent.sessionNotFound',
      { sessionId }
    )
  );
  return { handled: true };
}

export const sessionsCommand: SlashCommand = defineCommand({
  name: 'sessions',
  description:
    'List previous sessions to resume, or resume one by id (alias: resume)',
  execute: async (
    args: string[],
    context: CommandContext,
    rawArgs?: string
  ): Promise<CommandResult> => {
    // Shell tokenizing turns a link's `?query` into a glob object, so the
    // reference is read from the raw text.
    const reference = (rawArgs ?? args.join(' ')).trim();
    if (!reference) {
      if (context.openSessionPicker) {
        context.openSessionPicker();
      } else {
        notify(
          context,
          getI18n().t('commands:slashMessages.sessionSelectorNotAvailable')
        );
      }
      return { handled: true };
    }
    try {
      return await resumeSessionByReference(reference, context);
    } catch (error) {
      logException(error, 'Error loading sessions');
      notify(
        context,
        getI18n().t(
          isSessionIndexDiskFull()
            ? 'commands:slashMessages.errorLoadingSessionsDiskFull'
            : 'commands:slashMessages.errorLoadingSessions'
        )
      );
      return { handled: true };
    }
  },
});

export const resumeCommand: SlashCommand = defineCommand({
  ...sessionsCommand,
  name: 'resume',
  description:
    'Resume a session by id, or list previous sessions (alias: sessions)',
});
