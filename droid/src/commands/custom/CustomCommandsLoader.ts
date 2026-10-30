import { CommandSource } from '@factory/common/settings';
import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';

import { executeCustomCommand } from '@/commands/custom/executeCustomCommand';
import { SlashCommandMenuGroup, SlashCommandSource } from '@/commands/enums';
import { commandRegistry } from '@/commands/registry';
import type {
  CommandResult,
  DeferredPromptResolveContext,
  SlashCommand,
} from '@/commands/types';
import { MessageType } from '@/hooks/enums';
import { getI18n } from '@/i18n';
import { getSettingsService } from '@/services/SettingsService';

import type { CustomCommand } from '@factory/common/settings';

/** How the slash menu describes a custom command, with its arguments. */
export function getCustomCommandDescription(
  command: Pick<CustomCommand, 'description' | 'argumentHint'>
): string {
  return command.argumentHint
    ? `${command.description} • ${command.argumentHint}`
    : command.description;
}

class CustomCommandsLoader {
  /**
   * Get custom commands from hierarchical settings
   */
  public async getCommands(): Promise<CustomCommand[]> {
    const manager = getSettingsService().getManager();
    const settings = await manager.getResolvedSettings();
    return settings.commands ?? [];
  }

  /**
   * Atomically swaps the registered custom commands. Synchronous so callers
   * can discover concurrently and the registry is never observed mid-swap.
   */
  public registerCommands(commands: CustomCommand[]): void {
    const slashCommands = commands.map((meta): SlashCommand => {
      const desc = getCustomCommandDescription(meta);
      const resolveCustomPrompt = async (
        args: string[],
        context: DeferredPromptResolveContext,
        rawArgs?: string
      ): Promise<CommandResult> => {
        context.addEphemeralSystemMessage(
          getI18n().t('commands:slashMessages.customCommandRunning', {
            name: meta.name,
          }),
          {
            messageType: MessageType.Text,
            visibility: MessageVisibility.UserOnly,
          }
        );
        return executeCustomCommand(meta, args, { rawArgs });
      };
      return {
        name: meta.name,
        description: desc,
        // Custom/plugin commands expand into an agent prompt: regular message
        // semantics while busy (architecture §6).
        busyBehavior: 'steer-or-queue',
        menuGroup:
          meta.source === CommandSource.Plugin
            ? SlashCommandMenuGroup.PluginCommands
            : SlashCommandMenuGroup.CustomCommands,
        resolveDeferredPrompt: resolveCustomPrompt,
        execute: async (args, context, rawArgs) =>
          resolveCustomPrompt(args, context, rawArgs),
      };
    });
    commandRegistry.replaceSource(SlashCommandSource.Custom, slashCommands);
  }

  public unregisterAll(): void {
    commandRegistry.replaceSource(SlashCommandSource.Custom, []);
  }
}

export const customCommandsLoader = new CustomCommandsLoader();
