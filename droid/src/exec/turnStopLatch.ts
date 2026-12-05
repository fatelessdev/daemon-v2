import {
  AgentTurnCompletionReason,
  AgentTurnStopReason,
  InterruptReason,
} from '@factory/droid-sdk-core/protocol/droid';

import type { ExecRunnerProps } from '@/exec/types';
import { ShutdownSignal } from '@/utils/enums';

/**
 * A run's stop signal, held for the turn it stops. The first stop is the
 * run's: it stops the turn that is running, or the next one as soon as that
 * turn can be stopped, and a later stop changes nothing.
 */
export function createTurnStopLatch() {
  let interruption: InterruptReason | undefined;
  let stopRunningTurn: ((reason: InterruptReason) => Promise<void>) | undefined;
  return {
    interruption: () => interruption,
    stop(reason: InterruptReason): void {
      if (interruption !== undefined) return;
      interruption = reason;
      void stopRunningTurn?.(reason);
    },
    turnEnded(): void {
      stopRunningTurn = undefined;
    },
    callbacks: {
      onInterruptReady: (stopAgent) => {
        stopRunningTurn = stopAgent;
        // A signal before the turn could be stopped had no turn to stop yet.
        if (interruption !== undefined) void stopAgent(interruption);
      },
      // A turn a SIGTERM or a SIGHUP stopped ends with its process, as every
      // shutdown stop does; SIGINT's stays the user's cancellation.
      getTurnCompletion: (reason) =>
        reason === AgentTurnCompletionReason.Cancelled &&
        interruption === InterruptReason.Shutdown
          ? {
              reason: AgentTurnCompletionReason.ProcessExit,
              stopReason: AgentTurnStopReason.Exit,
            }
          : { reason },
    } satisfies ExecRunnerProps['callbacks'],
  };
}

/**
 * Why each signal the process exits on stops a turn: SIGINT is the user's
 * stop, SIGTERM a supervisor's shutdown, SIGHUP the terminal's, and SIGBREAK
 * (Windows Ctrl+Break) the console's.
 */
const STOP_SIGNAL_CAUSE: Record<ShutdownSignal, InterruptReason> = {
  [ShutdownSignal.SIGINT]: InterruptReason.User,
  [ShutdownSignal.SIGTERM]: InterruptReason.Shutdown,
  [ShutdownSignal.SIGHUP]: InterruptReason.Shutdown,
  [ShutdownSignal.SIGBREAK]: InterruptReason.Shutdown,
};

/**
 * Calls `stop` with the cause of each stop signal until the returned undo
 * runs.
 */
export function onStopSignal(
  stop: (reason: InterruptReason) => void
): () => void {
  const listeners = Object.values(ShutdownSignal).map(
    (signal) => [signal, () => stop(STOP_SIGNAL_CAUSE[signal])] as const
  );
  for (const [signal, listener] of listeners) {
    process.on(signal, listener);
  }
  return () => {
    for (const [signal, listener] of listeners) {
      process.removeListener(signal, listener);
    }
  };
}
