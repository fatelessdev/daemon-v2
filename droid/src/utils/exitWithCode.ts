import { logWarn } from '@factory/logging';

import { installOwnedProcessLifecycle } from '@/runtime/agent/OwnedProcessHost';
import { ShutdownReason } from '@/utils/enums';
import { restoreShellTerminalState } from '@/utils/interactiveTerminalState';
import { getShutdownCoordinator } from '@/utils/shutdownCoordinator';

let terminalRestorePromise: Promise<void> | undefined;

function restoreTerminalForExit(): Promise<void> {
  terminalRestorePromise ??= restoreShellTerminalState().catch((error) => {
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
});

// Synchronous version for event handlers that can't be async
// This starts the cleanup process but doesn't wait for it
export function exitWithCodeSync(code: number) {
  // Start the async cleanup but don't await it
  void exitWithCode(code);
}
