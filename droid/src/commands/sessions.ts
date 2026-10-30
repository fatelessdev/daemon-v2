import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';
import { logException, logInfo } from '@factory/logging';
import { isSessionIndexDiskFull } from '@factory/runtime/session-index';

import { defineCommand } from '@/commands/defineCommand';
import { CommandContext, CommandResult, SlashCommand } from '@/commands/types';
import { MessageType } from '@/hooks/enums';
import { getI18n } from '@/i18n';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import { getSessionService } from '@/services/SessionService';

/** A session link such as `https://app.factory.ai/sessions/<id>` names its id. */
export function toSessionId(reference: string): string {
  if (!URL.canParse(reference)) return reference;
  const [, id] =
    /^\/sessions\/([^/]+)\/?$/.exec(new URL(reference).pathname) ?? [];
  return id ?? reference;
}

function notify(context: CommandContext, content: string): void {
  context.addEphemeralSystemMessage(content, {
    messageType: MessageType.SystemNotification,
    visibility: MessageVisibility.UserOnly,
  });
}

async function showSessionSelector(
  context: CommandContext
): Promise<CommandResult> {
  // Get current working directory for project-aware session listing
  const currentCwd = getAgentWorkingDirectory();
  const sessionService = getSessionService();
  const sessions = await sessionService.getSessionsForSelector(currentCwd);

  if (sessions.length === 0) {
    // With a list to show, the picker carries this line itself.
    if (isSessionIndexDiskFull()) {
      notify(
        context,
        getI18n().t('commands:slashMessages.errorLoadingSessionsDiskFull')
      );
    }
    notify(context, getI18n().t('commands:slashMessages.noSessionsFound'));
    return { handled: true };
  }

  // Log session counts for debugging
  const currentFolderCount = sessions.filter((s) => s.isCurrentProject).length;
  const favoritesCount = sessions.filter((s) => s.isFavorite).length;
  logInfo('Sessions retrieved', {
    totalCount: sessions.length,
    count: currentFolderCount,
    currentCount: favoritesCount,
    cwd: currentCwd,
  });

  if (context.showSessionSelector) {
    context.showSessionSelector(sessions);
    return { handled: true };
  }

  notify(
    context,
    getI18n().t('commands:slashMessages.sessionSelectorNotAvailable')
  );
  return { handled: true };
}

/**
 * Opens a session named by id or session link. The lookup spans every
 * project folder, unlike the picker, which caps sessions from other folders.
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
  if (!session) {
    notify(context, getI18n().t('errors:agent.sessionNotFound', { sessionId }));
    return { handled: true };
  }

  context.resumeSession(session);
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
    try {
      return reference
        ? await resumeSessionByReference(reference, context)
        : await showSessionSelector(context);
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
