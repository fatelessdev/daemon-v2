import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';
import { logException } from '@factory/logging';

import { getCommandSessionId } from '@/commands/_helpers/commandSession';
import { defineCommand } from '@/commands/defineCommand';
import { CommandContext, CommandResult, SlashCommand } from '@/commands/types';
import type { SessionTreePanePayload } from '@/components/panes/types';
import { MessageType } from '@/hooks/enums';
import { getI18n } from '@/i18n';
import { PaneKind } from '@/panes/enums';
import { buildSessionTree } from '@/services/session-tree/buildSessionTree';
import { collectSessionFamily } from '@/services/session-tree/collectSessionFamily';
import { getSessionService } from '@/services/SessionService';

export const treeCommand: SlashCommand = defineCommand({
  name: 'tree',
  description: 'Navigate the session fork tree',
  execute: async (
    _args: string[],
    context: CommandContext
  ): Promise<CommandResult> => {
    const { addEphemeralSystemMessage, openPane } = context;

    if (!openPane) {
      addEphemeralSystemMessage(
        getI18n().t('commands:slashMessages.tree.notAvailable'),
        {
          messageType: MessageType.SystemNotification,
          visibility: MessageVisibility.UserOnly,
        }
      );
      return { handled: true };
    }

    const sessionService = getSessionService();
    const currentSessionId = getCommandSessionId(context);
    if (!currentSessionId) {
      addEphemeralSystemMessage(
        getI18n().t('commands:slashMessages.tree.empty'),
        {
          messageType: MessageType.SystemNotification,
          visibility: MessageVisibility.UserOnly,
        }
      );
      return { handled: true };
    }

    try {
      const members = await collectSessionFamily({
        sessionsDir: sessionService.getSessionsRootDirectory(),
        currentSessionId,
      });
      const tree = buildSessionTree({ members, currentSessionId });
      if (
        tree.roots.length === 0 ||
        getCommandSessionId(context) !== currentSessionId
      ) {
        addEphemeralSystemMessage(
          getI18n().t('commands:slashMessages.tree.empty'),
          {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
          }
        );
        return { handled: true };
      }

      openPane(PaneKind.Tree, {
        tree,
        currentSessionId,
      } satisfies SessionTreePanePayload);
    } catch (error) {
      logException(error, 'Failed to build session tree');
      addEphemeralSystemMessage(
        getI18n().t('commands:slashMessages.tree.empty'),
        {
          messageType: MessageType.SystemNotification,
          visibility: MessageVisibility.UserOnly,
        }
      );
    }

    return { handled: true };
  },
});
