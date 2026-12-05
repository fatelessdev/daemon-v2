import { logWarn } from '@factory/logging';

import { installOwnedProcessLifecycle } from '@/runtime/agent/OwnedProcessHost';
import { ShutdownReason } from '@/utils/enums';
import {
  isAlternateScreenActive,
  restoreShellTerminalState,
} from '@/utils/interactiveTerminalState';
import { endProgramResume } from '@/utils/programResume';
import { getShutdownCoordinator } from '@/utils/shutdownCoordinator';

let terminalRestorePromise: Promise<void> | undefined;

function restoreTerminalForExit(): Promise<void> {
  terminalRestorePromise ??= restoreShellTerminalState({
    exitAlternateScreen: isAlternateScreenActive(),
  }).catch((error) => {
    logWarn('[exitWithCode] Failed to restore shell terminal state', {
      error,
    });
  });
  return terminalRestorePromise;
}

export async function exitWithCode(code: number) {
  await restoreTerminalForExit();
  const coordinator = getShutdownCoordinator();
  return coordinator.requestExit({
    reason: ShutdownReason.Other,
    exitCode: code,
  });
}

// Every owned entrypoint imports this module statically, so the owned agent
// host is wired to the process shutdown path before any agent code runs.
installOwnedProcessLifecycle({
  registerShutdownHook: (name, hook, options) => {
    getShutdownCoordinator().registerHook(name, hook, options);
  },
  publishExitCode: (code) => {
    getShutdownCoordinator().publishExitCode(code);
  },
  exit: exitWithCode,
  logWarn,
});

/**
 * Starts the exit of a Droid the user ended, which the terminal must not
 * bring back. Exits a signal or the terminal's loss causes keep the resume
 * record: a restarted terminal needs it.
 */
export function exitByUser(code: number): void {
  endProgramResume();
  void exitWithCode(code);
}
