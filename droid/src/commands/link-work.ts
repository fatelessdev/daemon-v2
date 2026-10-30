import { fetch } from '@factory/droid-core/api/fetch';
import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';
import { logException, logInfo } from '@factory/logging';
import { FetchError } from '@factory/logging/errors';
import { type ParsedWorkItem, parseWorkItemUrl } from '@factory/utils/workItem';

import { isSessionInBackend } from '@/api/sessions';
import { CommandContext, CommandResult, SlashCommand } from '@/commands/types';
import { MessageType } from '@/hooks/enums';
import { getI18n } from '@/i18n';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';

const CLEAR_KEYWORD = 'clear';

const PLATFORM_LABELS: Record<'linear', string> = {
  linear: 'Linear',
};

/**
 * Backend errors tagged `displayToUser: true` carry curated, user-facing
 * copy in `detail` (see ResponseError.toPublicObject). Render that instead
 * of FetchError's raw `<status> {json}` message.
 */
function getUserFacingErrorMessage(error: unknown): string {
  const fallback = error instanceof Error ? error.message : 'Unknown error';
  if (!(error instanceof FetchError)) {
    return fallback;
  }
  const match = error.message.match(/\{[\s\S]*\}/);
  if (!match) {
    return fallback;
  }
  let body: unknown;
  try {
    body = JSON.parse(match[0]);
  } catch {
    return fallback;
  }
  if (typeof body !== 'object' || body === null || !('detail' in body)) {
    return fallback;
  }
  const { detail } = body;
  if (
    !('displayToUser' in body) ||
    body.displayToUser !== true ||
    typeof detail !== 'string' ||
    detail.length === 0
  ) {
    return fallback;
  }
  return detail;
}

function createLinkWorkCommand(): SlashCommand {
  return {
    name: 'link-work',
    description:
      'Link this session to a work item for cost tracking (/link-work <url> | clear)',
    execute: async (
      args: string[],
      context: CommandContext,
      rawArgs?: string
    ): Promise<CommandResult> => {
      const { addEphemeralSystemMessage } = context;
      const notify = (content: string): void =>
        addEphemeralSystemMessage(content, {
          messageType: MessageType.SystemNotification,
          visibility: MessageVisibility.UserOnly,
        });

      const input = (rawArgs ?? args.join(' ')).trim();
      const sessionId = getSessionService().getCurrentSessionId();
      const { remoteDroid } = context;

      if (sessionId && remoteDroid) {
        // A remote droid's work item lives on the session its own machine
        // synced; this machine's setting says nothing about it.
        let synced: boolean;
        try {
          synced = await isSessionInBackend(sessionId);
        } catch (error) {
          logException(error, 'Error looking up remote droid session');
          notify(
            getI18n().t('commands:slashMessages.errorLinkingWork', {
              message: getUserFacingErrorMessage(error),
            })
          );
          return { handled: true };
        }
        if (!synced) {
          notify(
            getI18n().t('commands:slashMessages.linkWorkRemoteNotSynced', {
              machine: remoteDroid.machine,
            })
          );
          return { handled: true };
        }
      } else if (
        sessionId &&
        !(getSettingsService().getSettings().general?.cloudSessionSync ?? true)
      ) {
        notify(
          getI18n().t('commands:slashMessages.linkWorkRequiresCloudSessionSync')
        );
        return { handled: true };
      }

      // No args: reflect the currently linked work item.
      if (!input) {
        if (!sessionId) {
          notify(getI18n().t('commands:slashMessages.linkWorkUsage'));
          return { handled: true };
        }
        try {
          const response = await fetch(`/api/sessions/${sessionId}/work-item`, {
            method: 'GET',
          });
          const { linkedWorkItemUrl } = (await response.json()) as {
            linkedWorkItemUrl: string | null;
          };
          if (!linkedWorkItemUrl) {
            notify(getI18n().t('commands:slashMessages.noWorkLinked'));
          } else {
            const current = parseWorkItemUrl(linkedWorkItemUrl);
            if (current && current.ticketId) {
              notify(
                getI18n().t('commands:slashMessages.workLinkCurrentTicket', {
                  ticket: current.ticketId,
                  platform: PLATFORM_LABELS[current.platform],
                  url: linkedWorkItemUrl,
                })
              );
            } else {
              notify(
                getI18n().t('commands:slashMessages.workLinkCurrent', {
                  url: linkedWorkItemUrl,
                })
              );
            }
          }
          return { handled: true };
        } catch (error) {
          logException(error, 'Error reading linked work item');
          notify(
            getI18n().t('commands:slashMessages.errorLinkingWork', {
              message: getUserFacingErrorMessage(error),
            })
          );
          return { handled: true };
        }
      }

      if (!sessionId) {
        notify(getI18n().t('commands:slashMessages.noActiveSessionToLinkWork'));
        return { handled: true };
      }

      const clearing = input.toLowerCase() === CLEAR_KEYWORD;

      let parsed: ParsedWorkItem | null = null;
      if (!clearing) {
        parsed = parseWorkItemUrl(input);
        if (!parsed) {
          notify(getI18n().t('commands:slashMessages.invalidWorkItemUrl'));
          return { handled: true };
        }
      }

      const workItemUrl = parsed ? parsed.url : null;

      try {
        await fetch(`/api/sessions/${sessionId}/work-item`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ workItemUrl }),
        });

        logInfo('[LinkWork Command] Session work item updated', {
          sessionId,
        });

        if (clearing) {
          notify(getI18n().t('commands:slashMessages.workLinkCleared'));
        } else if (parsed && parsed.ticketId) {
          notify(
            getI18n().t('commands:slashMessages.workLinkedTicket', {
              ticket: parsed.ticketId,
              platform: PLATFORM_LABELS[parsed.platform],
            })
          );
        } else {
          notify(
            getI18n().t('commands:slashMessages.workLinked', {
              url: workItemUrl ?? '',
            })
          );
        }
        return { handled: true };
      } catch (error) {
        logException(error, 'Error linking work item');
        notify(
          getI18n().t('commands:slashMessages.errorLinkingWork', {
            message: getUserFacingErrorMessage(error),
          })
        );
        return { handled: true };
      }
    },
  };
}

export const linkWorkCommand = createLinkWorkCommand();
