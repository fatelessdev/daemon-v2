import { getProcessEnvironment } from '@factory/runtime/environment';
import { getErrorKind } from '@factory/utils/errors/errorCode';

import { ANSI } from '@/components/chat/constants';
import { deferStartupWarning } from '@/utils/startupTrace';
import {
  takeKittyProtocolPop,
  writeProtocolSequence,
} from '@/utils/terminalCapabilityProbe';

type TerminalLike = {
  isTTY?: boolean;
  write: (text: string, callback?: () => void) => unknown;
};

interface RestoreInteractiveTerminalStateParams {
  setRawMode?: (isEnabled: boolean) => void;
  stdout?: TerminalLike;
  enableFocusReporting?: boolean;
  enableBracketedPaste?: boolean;
  enableTmuxExtendedKeys?: boolean;
  hideCursor?: boolean;
}

export function requestTmuxExtendedKeyMode(
  stdout: TerminalLike = process.stdout
): void {
  if (!getProcessEnvironment().TMUX || !stdout?.isTTY) {
    return;
  }

  stdout.write(ANSI.ENABLE_XTERM_MODIFY_OTHER_KEYS);
}

export function restoreInteractiveTerminalState({
  setRawMode,
  stdout = process.stdout,
  enableFocusReporting = true,
  enableBracketedPaste = true,
  enableTmuxExtendedKeys = true,
  hideCursor = true,
}: RestoreInteractiveTerminalStateParams): void {
  try {
    setRawMode?.(true);
  } catch {
    // no-op
  }

  if (!stdout?.isTTY) {
    return;
  }

  if (enableFocusReporting) {
    stdout.write(ANSI.ENABLE_FOCUS_REPORTING);
  }
  if (enableBracketedPaste) {
    stdout.write(ANSI.ENABLE_BRACKETED_PASTE);
  }
  if (enableTmuxExtendedKeys) {
    requestTmuxExtendedKeyMode(stdout);
  }
  if (hideCursor) {
    stdout.write(ANSI.HIDE_CURSOR);
  }
}

interface RestoreShellTerminalStateParams {
  setRawMode?: (isEnabled: boolean) => void;
  stdout?: TerminalLike;
  exitAlternateScreen?: boolean;
}

export async function restoreShellTerminalState({
  setRawMode,
  stdout = process.stdout,
  exitAlternateScreen = false,
}: RestoreShellTerminalStateParams = {}): Promise<void> {
  try {
    if (setRawMode) {
      setRawMode(false);
    } else if (process.stdin.isTTY) {
      process.stdin.setRawMode?.(false);
    }
  } catch {
    // no-op
  }

  // One write: a console write blocks until the console host takes it,
  // milliseconds apiece under Windows ConPTY, and every exit waits on this.
  await writeProtocolSequence(
    [
      exitAlternateScreen ? ANSI.EXIT_ALTERNATE_SCREEN : '',
      ANSI.SHOW_CURSOR,
      getProcessEnvironment().TMUX ? ANSI.DISABLE_XTERM_MODIFY_OTHER_KEYS : '',
      ANSI.DISABLE_FOCUS_REPORTING,
      ANSI.DISABLE_BRACKETED_PASTE,
      takeKittyProtocolPop(),
    ].join(''),
    stdout
  );
}

// ---------------------------------------------------------------------------
// Terminal process handoff
//
// A blocking update restart spawns the new binary as a child with inherited
// stdio and parks this process as a TTY shim. The interactive surface that
// owns the terminal must surrender it first: unmount Ink, drop stdin
// listeners, and restore shell terminal state. Headless processes register no
// owner, but preparation still releases any stdin resumed by startup probes.
// ---------------------------------------------------------------------------

/**
 * Teardown callback registered by the surface that currently owns the
 * terminal. Invoked at most once per process, right before an update restart
 * spawns the replacement binary.
 */
type TerminalProcessHandoffPreparer = () => Promise<void> | void;

interface HandoffExitSignal {
  promise: Promise<void>;
  resolve: () => void;
}

/**
 * Single owner of the process-handoff protocol state, transitioning
 * `idle → preparing → parked`. The pieces used to live as independent
 * globals, which made contradictory combinations representable (an owner
 * registered after the terminal was surrendered, an exit handshake armed
 * with no handoff). Every transition goes through the exported entry points
 * below; contradictions are absorbed and logged instead of stored.
 */
const handoffCoordinator: {
  /**
   * `idle` until an update restart claims this process; `preparing` while
   * the owner surrenders the terminal; `parked` once stdin is released and
   * the process lives on only as the restarted child's TTY shim.
   */
  state: 'idle' | 'preparing' | 'parked';
  owner: TerminalProcessHandoffPreparer | null;
  exitSignal: HandoffExitSignal | null;
  reason: 'update' | 'deployment';
} = {
  state: 'idle',
  owner: null,
  exitSignal: null,
  reason: 'update',
};

/**
 * Register the current terminal owner's handoff preparer. The single slot is
 * last-registration-wins, and a stale unregister cannot clear a newer owner.
 * Once a handoff has begun the owner slot can never be consumed again, so a
 * late registration is absorbed (logged, not stored) rather than letting
 * `hasTerminalProcessHandoffOwner` report an owner that cannot be invoked.
 */
export function registerTerminalProcessHandoffPreparer(
  preparer: TerminalProcessHandoffPreparer
): () => void {
  if (handoffCoordinator.state !== 'idle') {
    deferStartupWarning((warn) =>
      warn('Terminal handoff owner registered after the handoff began', {
        state: handoffCoordinator.state,
      })
    );
    return () => {};
  }
  handoffCoordinator.owner = preparer;
  return () => {
    if (handoffCoordinator.owner === preparer) {
      handoffCoordinator.owner = null;
    }
  };
}

/**
 * Whether an interactive surface currently owns the terminal. Raw terminal
 * output such as the update spinner must stay silent while this is true.
 */
export function hasTerminalProcessHandoffOwner(): boolean {
  return handoffCoordinator.owner !== null;
}

/**
 * Whether an update restart has claimed this process as its TTY shim. Once
 * true, the process must never render to or exit from the terminal again.
 */
export function isProcessHandoffInProgress(): boolean {
  return handoffCoordinator.state !== 'idle';
}

/**
 * Arm the exit-continuation handshake and return the promise the app
 * preparer awaits. The main waitUntilExit continuation resolves it after
 * cleanup, making the restart notice the parent's final terminal write.
 */
export function armProcessHandoffExitSignal(): Promise<void> {
  if (handoffCoordinator.state === 'idle') {
    // Arming belongs inside the owner's preparer; before a handoff begins
    // there is no restart to hand off to. Still functional so misuse cannot
    // deadlock a caller, but logged as a protocol violation.
    deferStartupWarning((warn) =>
      warn('Process handoff exit signal armed before any handoff began')
    );
  }
  if (!handoffCoordinator.exitSignal) {
    let resolve!: () => void;
    const promise = new Promise<void>((resolvePromise) => {
      resolve = resolvePromise;
    });
    handoffCoordinator.exitSignal = { promise, resolve };
  }
  return handoffCoordinator.exitSignal.promise;
}

/**
 * Signal the armed handoff preparer that the main exit continuation finished.
 * Completing a handshake that was never armed is a protocol violation: it is
 * absorbed (logged) and cannot pre-resolve a handshake armed later.
 */
export function signalProcessHandoffExitComplete(): void {
  if (!handoffCoordinator.exitSignal) {
    deferStartupWarning((warn) =>
      warn(
        'Process handoff exit completion signaled without an armed handshake'
      )
    );
    return;
  }
  handoffCoordinator.exitSignal.resolve();
}

/**
 * Surrender the terminal before an update restart. The first call moves the
 * coordinator out of `idle` and consumes the owner before awaiting it, so
 * concurrent preparation runs the owner at most once. Teardown failures are
 * logged but never block the restart.
 */
export async function prepareTerminalForProcessHandoff(
  reason: 'update' | 'deployment' = 'update'
): Promise<boolean> {
  if (handoffCoordinator.state === 'idle') {
    handoffCoordinator.state = 'preparing';
    handoffCoordinator.reason = reason;
  }
  const preparer = handoffCoordinator.owner;
  handoffCoordinator.owner = null;

  if (preparer) {
    try {
      await preparer();
    } catch (error) {
      deferStartupWarning((warn) =>
        warn('Terminal process handoff preparer failed', {
          reason: getErrorKind(error),
        })
      );
    }
  }

  // A stream that was ever resumed can keep reading the TTY descriptor even
  // with no listeners. This also applies before the full App mounts: startup
  // probes may already have resumed stdin even though no terminal owner has
  // registered yet. Destroy this process's stream so the parked parent cannot
  // race the restarted child for typed bytes.
  try {
    process.stdin.pause();
    process.stdin.destroy();
  } catch (error) {
    deferStartupWarning((warn) =>
      warn('Failed to release stdin during process handoff', {
        reason: getErrorKind(error),
      })
    );
  }
  // Parked at stdin release: from here the process cannot read the terminal,
  // regardless of how long a still-running owner teardown takes.
  handoffCoordinator.state = 'parked';
  return preparer !== null;
}

/**
 * Write the single restart notice shown when an interactive surface
 * surrenders the terminal. Fall back to English if i18n is unavailable.
 *
 * This module sits on the router's import path through `exitWithCode`; the
 * i18n module (and the React binding and locale bundles behind it) loads
 * here, on the restart path only.
 */
export async function writeUpdateRestartNotice(
  stdout: TerminalLike = process.stdout
): Promise<void> {
  const deployment = handoffCoordinator.reason === 'deployment';
  let text = deployment
    ? 'Restarting Droid…'
    : 'Update installed — restarting Droid…';
  try {
    const { getI18n } = await import('@/i18n');
    text = getI18n().t(
      deployment
        ? 'common:deploymentLogin.restarting'
        : 'common:updateSpinner.restarting'
    );
  } catch {
    // The notice must still print on paths where i18n was not initialized.
  }
  stdout.write(`\n${text}\n`);
}
