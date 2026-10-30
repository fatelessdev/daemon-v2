import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';
import { logException } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';

import { CommandContext, CommandResult, SlashCommand } from '@/commands/types';
import { MessageType } from '@/hooks/enums';
import { getI18n } from '@/i18n';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import { getFolderTrustService } from '@/services/FolderTrustService';
import {
  changeSessionWorkingDirectory,
  resolveWorkingDirectoryPath,
} from '@/utils/sessionCwd';

export function getCwdErrorMessage(error: unknown): string {
  if (error instanceof MetaError && typeof error.metadata?.path === 'string') {
    return `${error.message}: ${error.metadata.path}`;
  }

  return error instanceof Error ? error.message : String(error);
}

// eslint-disable-next-line factory/constants-file-organization
export const cwdCommand: SlashCommand = {
  name: 'cwd',
  description: 'Change the current session working directory',
  execute: async (
    args: string[],
    context: CommandContext
  ): Promise<CommandResult> => {
    const {
      addEphemeralSystemMessage,
      onWorkingDirectoryChanged,
      remoteDroid,
    } = context;
    const notify = (content: string): void =>
      addEphemeralSystemMessage(content, {
        messageType: MessageType.SystemNotification,
        visibility: MessageVisibility.UserOnly,
      });
    const targetPath = args.join(' ').trim();

    if (!targetPath) {
      if (remoteDroid && !remoteDroid.cwd) {
        notify(
          getI18n().t('commands:slashMessages.remoteDroidCwdUnknown', {
            machine: remoteDroid.machine,
          })
        );
        return { handled: true };
      }
      notify(
        getI18n().t('commands:slashMessages.cwdCurrent', {
          path: remoteDroid ? remoteDroid.cwd : getAgentWorkingDirectory(),
        })
      );
      return { handled: true };
    }

    try {
      let resolvedPath: string;
      if (remoteDroid) {
        // The droid's machine resolves the path, and its daemon applies that
        // machine's folder trust; nothing here touches this machine's folders.
        resolvedPath = await remoteDroid.changeWorkingDirectory(targetPath);
      } else {
        // Folder trust gate (CLI-897): /cwd chdir + daemon child respawn would
        // load the target folder's project hooks/MCP servers. Confirm trust for
        // the target BEFORE switching, so an untrusted folder cannot execute
        // its config without an explicit decision.
        const resolvedTarget = resolveWorkingDirectoryPath(targetPath);
        if (getFolderTrustService().needsTrustPromptForPath(resolvedTarget)) {
          // Fail closed: when the gate needs a prompt but no prompt surface is
          // available, refuse the change rather than load untrusted config.
          const trusted =
            (await context.requestFolderTrust?.(resolvedTarget)) ?? false;
          if (!trusted) {
            notify(
              getI18n().t('commands:slashMessages.cwdTrustDeclined', {
                path: resolvedTarget,
              })
            );
            return { handled: true };
          }
        }
        resolvedPath = (await changeSessionWorkingDirectory(targetPath))!;
      }

      notify(
        getI18n().t('commands:slashMessages.cwdChanged', {
          path: resolvedPath,
        })
      );
      if (!remoteDroid) {
        try {
          await Promise.resolve(onWorkingDirectoryChanged?.(resolvedPath));
        } catch (error) {
          logException(
            error,
            'Error refreshing UI after working directory change'
          );
        }
      }
      return { handled: true };
    } catch (error) {
      logException(error, 'Error changing session working directory', {
        location: remoteDroid ? 'remote' : 'local',
      });
      notify(
        getI18n().t('commands:slashMessages.errorChangingCwd', {
          message: getCwdErrorMessage(error),
        })
      );
      return { handled: true };
    }
  },
};

// eslint-disable-next-line factory/constants-file-organization
export const cdCommand: SlashCommand = {
  ...cwdCommand,
  name: 'cd',
  description: 'Change the current session working directory (alias: cwd)',
};
