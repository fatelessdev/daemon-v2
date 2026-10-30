import type { SlashCommand } from '@/commands/types';

/**
 * Identity helper for declaring object-literal slash commands in command
 * modules. Command definitions are behavior wired to handlers, not constants,
 * so this is the sanctioned alternative to the per-file
 * `factory/constants-file-organization` suppression comment that plain
 * object-literal exports require.
 */
export function defineCommand(command: SlashCommand): SlashCommand {
  return command;
}
