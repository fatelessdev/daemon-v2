/**
 * The TUI's last resort: how the process ends on an error. A start that
 * failed and a crash end the same way. A crash is an error nothing caught,
 * or one that ended a session that was ready. The two differ in what the
 * line on stderr calls them, and a crash is quiet when the error is a write
 * to a terminal that is gone.
 *
 * It redirects console.* to the log file itself: a start can fail before the
 * run module has loaded, and what the exit then warns of belongs in that
 * file, not under the line.
 */
import '@/utils/patch-console';

import { logException, logInfo } from '@factory/logging';
import { isDiskFullErrno } from '@factory/utils/errors/errorCode';

import { failCurrentInProcessAgent } from '@/runtime/agent/AgentRuntimeScope';
import { ShutdownReason } from '@/utils/enums';
import { formatStartupError, writeFatalError } from '@/utils/format';
import {
  takeAlternateScreenExitToStderr,
  writeMainKeyboardChange,
} from '@/utils/interactiveTerminalState';
import { getShutdownCoordinator } from '@/utils/shutdownCoordinator';
import { markStartupFailed } from '@/utils/startupLatency';
import { hasRecordedStartupEvent } from '@/utils/startupTrace';
import { isBrokenTerminalWriteError } from '@/utils/terminalWriteErrors';
import type { ShutdownContext } from '@/utils/types';

/**
 * The claim on the first fatal error: the exit its report ends in. It is
 * taken before the report's first step runs, and it never rejects: a report
 * whose step throws still ends in status 1 and the error. A later error
 * joins that exit, and waits for the claim before it asks: an exit asked
 * for sooner would run its deadline while the first error's line is still
 * unwritten. It belongs to the coordinator whose exit it is, of which the
 * process has one.
 */
const firstReports = new WeakMap<
  ReturnType<typeof getShutdownCoordinator>,
  Promise<ShutdownContext>
>();

/**
 * Whether `error` ends the process quietly, with status 0: only a crash on a
 * write to a terminal that is gone does. A start that failed on that errno
 * still failed: a write to a file or a pipe carries it too.
 */
function isQuietCrash(error: unknown, isCrash: boolean): boolean {
  return isCrash && isBrokenTerminalWriteError(error);
}

/**
 * What was thrown, as text. It never throws: a value with no readable text
 * gets a fallback.
 */
function fatalErrorText(error: unknown): string {
  try {
    return String(formatStartupError(error));
  } catch {
    return `a thrown ${typeof error} with no readable text`;
  }
}

/**
 * Reports `error`, once the terminal is given back, and returns the exit to
 * ask for: one line on stderr, the stack after it under `DEBUG=1`, the log
 * entry under `context`, the start-up root closed as failed, and status 1.
 * A quiet crash is not reported: nothing is written, and its status is 0.
 */
async function reportFatalError(
  error: unknown,
  context: string,
  isCrash: boolean,
  giveBackTerminal?: () => Promise<void>
): Promise<ShutdownContext> {
  // No turn is given up without a terminal to give back: a crash writes its
  // line before the listener that reported it returns.
  // A give-back that fails is logged, and the error is reported all the same.
  if (giveBackTerminal) {
    await giveBackTerminal().catch((giveBackError: unknown) => {
      logException(giveBackError, '[tui] Could not give the terminal back');
    });
  }

  const text = fatalErrorText(error);
  const errorObj = error instanceof Error ? error : new Error(text);
  if (isQuietCrash(error, isCrash)) {
    logInfo('[TUI] Broken terminal write detected, exiting', {
      reason: context,
      errorMessage: errorObj.message,
    });
    return { reason: ShutdownReason.Other, exitCode: 0 };
  }

  // console.* goes to the log file, so the line meant for the terminal is
  // written to stderr itself. A path in the error's text can hold sequences
  // that set the modes just given back. Written on the alternate screen, the
  // line would be wiped when the exit leaves it. Redirected, the exit stays
  // with the terminal restore on stdout.
  writeFatalError(
    `${isCrash ? 'Critical error' : 'Startup failed'}: ${text}`,
    error,
    takeAlternateScreenExitToStderr()
  );
  writeMainKeyboardChange();
  // Close the startup root as failed here, ahead of the log entry, so that
  // no later step of the report decides it: a failure before readiness must
  // export an error outcome, not a bare exit_before_ready backstop close.
  // No-op when startup already completed.
  markStartupFailed(errorObj);
  logException(errorObj, context);
  return { reason: ShutdownReason.Other, exitCode: 1, error: errorObj };
}

/**
 * Ends the process on `error`. The first error is reported, and its exit
 * asked of the shutdown coordinator. A later one writes nothing: it demands
 * termination, which bounds how long the exit waits for a reader of stdio,
 * and joins that exit with its own status. A coordinator that throws or
 * rejects instead of taking a request ends nothing, so `process.exit` then
 * ends the process at once, with the status of that request, or with the
 * one the coordinator has recorded in `process.exitCode` when that is not
 * 0: a later request raises it from 0.
 */
async function handleFatalError(
  error: unknown,
  context: string,
  isCrash: boolean,
  giveBackTerminal?: () => Promise<void>
): Promise<void> {
  const coordinator = getShutdownCoordinator();
  const requestExit = async (exit: ShutdownContext): Promise<void> => {
    try {
      await coordinator.requestExit(exit);
    } catch {
      process.exit(Number(process.exitCode) || exit.exitCode);
    }
  };
  const firstReport = firstReports.get(coordinator);
  if (firstReport) {
    coordinator.requestTermination();
    await firstReport;
    await requestExit({
      reason: ShutdownReason.Other,
      exitCode: isQuietCrash(error, isCrash) ? 0 : 1,
    });
    return;
  }
  // The report starts in this turn, and a step of it can hand this handler
  // another error before it returns: that error must find the claim, and
  // ask for its exit after this one, whose request is therefore lined up
  // first. A step that throws gets no report of its own: the log may be
  // what threw.
  const report = Promise.withResolvers<ShutdownContext>();
  firstReports.set(coordinator, report.promise);
  const requested = report.promise.then(requestExit);
  report.resolve(
    reportFatalError(error, context, isCrash, giveBackTerminal).catch(() => ({
      reason: ShutdownReason.Other,
      exitCode: 1,
      error,
    }))
  );
  await requested;
}

/** An error nothing caught, which is a crash. */
function handleCriticalError(error: unknown, context: string): Promise<void> {
  return handleFatalError(error, context, true);
}

/**
 * An error that ended the TUI's run. Until the session is ready, it is a
 * start that failed. After that the start is over: the session crashed.
 * Ready means `agent_ready`: the chat input has mounted and the tools gate
 * has settled. A failure on a screen shown before that is a failed start.
 * Either way the report first gives back what the start took of the
 * terminal, as a step of the report: an error nothing caught that arrives
 * meanwhile joins this error's exit instead of taking it.
 */
export function handleStartupFailure(
  error: unknown,
  giveBackTerminal: () => Promise<void>
): Promise<void> {
  const crashed = hasRecordedStartupEvent('agent_ready');
  return handleFatalError(
    error,
    crashed ? 'Interactive session failed' : 'CLI startup failed',
    crashed,
    giveBackTerminal
  );
}

/** Sends every uncaught error of the process to `handleCriticalError`. */
export function installCriticalErrorHandlers(): void {
  process.on('uncaughtException', (error) => {
    if (failCurrentInProcessAgent(error)) {
      logException(error, '[tui] Uncaught exception in an in-process agent');
      return;
    }
    void handleCriticalError(error, 'Uncaught exception');
  });
  process.on('unhandledRejection', (reason) => {
    if (failCurrentInProcessAgent(reason)) {
      logException(
        reason,
        '[tui] Unhandled promise rejection in an in-process agent'
      );
      return;
    }
    void handleCriticalError(reason, 'Unhandled promise rejection');
  });
  process.stdout.on('error', (error) => {
    void handleCriticalError(error, 'process.stdout error');
  });
  process.stderr.on('error', (error) => {
    // A full disk under a redirected stderr costs only the lost line.
    if (isDiskFullErrno(error)) return;
    void handleCriticalError(error, 'process.stderr error');
  });
}
