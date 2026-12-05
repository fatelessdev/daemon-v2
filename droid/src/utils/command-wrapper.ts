import { logException, logInfo } from '@factory/logging';
import { isAbortError } from '@factory/utils/function';

import { getOwnedProcessHost } from '@/runtime/agent/OwnedProcessHost';
import { exitWithCode } from '@/utils/exitWithCode';

/**
 * Disables colors when stdout is not attached to a TTY, for clean log files.
 * Exec startup also calls this before it warms custom-model credentials: the
 * warmup keys its credential cache on process.env, so this write has to land
 * before that snapshot rather than only here, after it.
 */
export function disableColorsForNonTtyOutput(): void {
  if (!process.stdout.isTTY) {
    const host = getOwnedProcessHost();
    // Both are needed, and tool children inherit both: chalk obeys
    // FORCE_COLOR=0 but ignores NO_COLOR, while Python 3.13+ and uv turn
    // color on for any non-empty FORCE_COLOR and only NO_COLOR turns it off.
    host.setEnv('FORCE_COLOR', '0');
    host.setEnv('NO_COLOR', '1');
  }
}

const reportedErrors = new WeakSet<object>();

/**
 * Records that the command already showed `error` to the user, so
 * commandWrapper does not print it a second time.
 */
export function markErrorReported<T>(error: T): T {
  if (typeof error === 'object' && error !== null) {
    reportedErrors.add(error);
  }
  return error;
}

/** Whether the command already showed `error` to the user. */
export function isErrorReported(error: unknown): boolean {
  return typeof error === 'object' && error !== null
    ? reportedErrors.has(error)
    : false;
}

interface CommandWrapperOptions {
  cleanup: () => Promise<void>;
  /** Builds the stderr line for a failure the command did not report. */
  formatError: (error: unknown) => string;
}

export async function commandWrapper(
  commandFunction: () => Promise<void>,
  { cleanup: cleanupFunction, formatError }: CommandWrapperOptions
) {
  disableColorsForNonTtyOutput();

  // Set up signal handlers for cleanup
  let isShuttingDown = false;
  let handleSigInt: () => void;
  let handleSigTerm: () => void;

  function handleSignal(signal: string) {
    if (isShuttingDown) return;
    isShuttingDown = true;

    logInfo('Cleaning up after receiving signal', { signal });

    // Remove signal listeners to prevent recursive calls
    process.removeListener('SIGINT', handleSigInt);
    process.removeListener('SIGTERM', handleSigTerm);

    // Execute cleanup and exit
    cleanupFunction()
      .then(async () => {
        await exitWithCode(0);
      })
      .catch(async (error) => {
        logException(error, 'Error during cleanup (signal handler)');
        await exitWithCode(1);
      });
  }

  // Create named handler functions after handleSignal is defined
  handleSigInt = () => handleSignal('SIGINT');
  handleSigTerm = () => handleSignal('SIGTERM');

  // Register signal handlers for this command execution
  process.on('SIGINT', handleSigInt);
  process.on('SIGTERM', handleSigTerm);

  let exitCode = 0;
  try {
    await commandFunction();
  } catch (error) {
    logException(error, 'Error running droid command');
    // The log file is not a user-facing surface: without this line, a failure
    // the command did not report itself ends with a bare non-zero exit.
    if (!isShuttingDown && !isAbortError(error) && !isErrorReported(error)) {
      process.stderr.write(`${formatError(error)}\n`);
    }
    await cleanupFunction().catch((err) => {
      logException(err, 'Error during cleanup (after command error)');
    });
    exitCode = 1;
  } finally {
    // Clean up signal handlers before exiting
    process.removeListener('SIGINT', handleSigInt);
    process.removeListener('SIGTERM', handleSigTerm);
  }

  await exitWithCode(exitCode);
}
