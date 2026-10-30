import { defineCommand } from '@/commands/defineCommand';
import { CommandContext, CommandResult, SlashCommand } from '@/commands/types';
import { getI18n } from '@/i18n';
import { getSessionService } from '@/services/SessionService';
import { ShutdownTrigger } from '@/utils/enums';

function performQuit(
  context: CommandContext,
  triggeredAtMs: number
): CommandResult {
  context.appExit({ trigger: ShutdownTrigger.QuitCommand, triggeredAtMs });
  return { handled: true, shouldRunAgent: false };
}

// eslint-disable-next-line factory/constants-file-organization
export const quitCommand: SlashCommand = {
  name: 'quit',
  description: 'Exit from the Droid CLI',
  execute: async (_args: string[], context): Promise<CommandResult> => {
    const quitStartedAtMs = performance.now();
    const sessionId = getSessionService().getCurrentSessionId();
    // The loop warning asks the user to quit again, so it comes before the
    // droids confirmation, which would otherwise be asked twice. It counts
    // the loops the TUI already lists rather than asking the daemon, which
    // would put a round trip in front of every exit.
    const leaveConfirmed =
      !sessionId ||
      (context.confirmScheduledTaskLeave?.({
        actionKey: 'quit',
        repeatInstruction: getI18n().t(
          'commands:loop.leaveWarning.repeat.quit'
        ),
      }) ??
        true);
    if (!leaveConfirmed) {
      return { handled: true, shouldRunAgent: false };
    }
    const exitConfirmed =
      // Time spent deciding in the confirmation is not exit latency.
      context.confirmDroidsExit?.(() => {
        performQuit(context, performance.now());
      }) ?? true;
    if (!exitConfirmed) {
      return { handled: true, shouldRunAgent: false };
    }
    return performQuit(context, quitStartedAtMs);
  },
};

// `exit` must be a registered command, not a text alias: the command menu's
// Enter handler submits the typed text verbatim only when it exactly matches
// a registered name (getExactCommandTextFromInput), and otherwise runs the
// highlighted suggestion — an unregistered `/exit` dispatched whatever the
// fuzzy matcher ranked first for the query "exit" (e.g. /terminal-setup).
export const exitCommand: SlashCommand = defineCommand({
  ...quitCommand,
  name: 'exit',
  description: 'Exit from the Droid CLI (alias: quit)',
});
