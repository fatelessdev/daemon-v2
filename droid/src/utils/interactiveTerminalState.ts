import fs from 'node:fs';

import { getProcessEnvironment } from '@factory/runtime/environment';
import { ownsTerminalForeground } from '@factory/runtime/host';
import { getErrorKind } from '@factory/utils/errors/errorCode';

import { ANSI } from '@/components/chat/constants';
import { getEnv } from '@/environment';
import { SHUTDOWN_HOOK_PRIORITY } from '@/utils/constants';
import { MouseReportingBlock } from '@/utils/enums';
import { deferStartupWarning } from '@/utils/startupTrace';
import {
  isKittyProtocolEnabled,
  isKittyProtocolSupported,
  markKittyProtocolEnabled,
  writeProtocolSequence,
} from '@/utils/terminalCapabilityProbe';
import { getTerminalInfo, isGnuScreenSession } from '@/utils/terminalInfo';
import {
  takeLeftoverPointerShapeReset,
  takePointerShapeReset,
} from '@/utils/terminalPointerShape';
import type { ScreenModes } from '@/utils/types';

type TerminalLike = {
  isTTY?: boolean;
  write: (text: string, callback?: () => void) => unknown;
};

interface RestoreInteractiveTerminalStateParams {
  /**
   * Called with `true`. Ink counts each such call as a raw-mode hold, so pass
   * it only from a caller that later releases the hold it takes.
   */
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

// One entry per mounted surface that wants the mouse, so one unmounting
// under another that still shows keeps it on. A suspend turns it off for the
// shell and SIGCONT turns it back on.
const mouseHolds = new Set<object>();
// Surfaces that also want motion with no button held, while they have
// targets to show it over.
const mouseHoverHolds = new Set<object>();
// Whether the terminal reported it in this process, so a terminal where it
// never did keeps the bytes it always got.
let mouseHoverUsed = false;
// During an editor handoff, screen and mouse requests are only recorded.
let suspended = false;

/** Whether the terminal reports motion with no button held. */
export function isMouseHoverReporting(): boolean {
  return mouseHolds.size > 0 && mouseHoverHolds.size > 0;
}

/** Off for every mouse mode this process turned on. */
export function getMouseReportingOff(): string {
  return mouseHoverUsed
    ? ANSI.DISABLE_MOUSE_REPORTING + ANSI.DISABLE_MOUSE_HOVER_REPORTING
    : ANSI.DISABLE_MOUSE_REPORTING;
}

function getMouseReportingSequence(): string {
  if (mouseHolds.size === 0) return getMouseReportingOff();
  if (mouseHoverHolds.size > 0) {
    return ANSI.ENABLE_MOUSE_REPORTING + ANSI.ENABLE_MOUSE_HOVER_REPORTING;
  }
  // kitty and Ghostty end all tracking on any mode's off, so hover's goes
  // before the modes that stay on.
  return mouseHoverUsed
    ? ANSI.DISABLE_MOUSE_HOVER_REPORTING + ANSI.ENABLE_MOUSE_REPORTING
    : ANSI.ENABLE_MOUSE_REPORTING;
}

function writeMouseReporting(stdout: TerminalLike): void {
  const hover = isMouseHoverReporting();
  if (hover) mouseHoverUsed = true;
  if (suspended) return;
  if (!stdout?.isTTY) return;
  stdout.write(
    (hover ? takeLeftoverPointerShapeReset() : '') + getMouseReportingSequence()
  );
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
  stdout.write(ANSI.ENABLE_COLOR_SCHEME_REPORTING);
  // Off unless a surface owns it: also clears a mode a killed process left on.
  stdout.write(getMouseReportingSequence());
  if (enableTmuxExtendedKeys) {
    requestTmuxExtendedKeyMode(stdout);
  }
  if (hideCursor) {
    stdout.write(ANSI.HIDE_CURSOR);
  }
}

/**
 * Whether this process's group holds the terminal's foreground: false after a
 * shell's `bg`, which sends SIGCONT but keeps the terminal; its `fg` sends
 * another.
 */
export function ownsInteractiveTerminal(): boolean {
  try {
    return ownsTerminalForeground(0);
  } catch {
    // No way to ask (no bun:ffi or no tty): keep restoring as before.
    return true;
  }
}

const MAIN_SCREEN_MODES: ScreenModes = {
  alternateScreen: false,
  keyboard: false,
  alternateScrollOff: false,
};

// What the terminal has now. Exit paths can run while a full-screen surface
// owns the alternate buffer, and writing ?1049l unconditionally is not safe:
// on the main screen some terminals still apply its cursor restore and jump
// the prompt to the top.
let screenModes: ScreenModes = { ...MAIN_SCREEN_MODES };
// What the screen asked for; a resume applies the latest.
let wantedModes = MAIN_SCREEN_MODES;
// Whether this process's Kitty flags are on the main screen's stack. Each
// screen has a stack of its own, so while the alternate screen is up the main
// screen's push or pop waits for leaving it.
let mainKeyboardPushed = false;
// A suspend handed the main screen's keys to a shell or editor unencoded.
let keyboardSuspended = false;

function takeMainKeyboardChange(): string {
  if (screenModes.alternateScreen) return '';
  const wanted = isKittyProtocolEnabled() && !keyboardSuspended;
  if (wanted === mainKeyboardPushed) return '';
  mainKeyboardPushed = wanted;
  return wanted ? ANSI.PUSH_KITTY_KEYBOARD : ANSI.POP_KITTY_KEYBOARD;
}

/**
 * Writes the main screen's Kitty push or pop still owed, to stdout, which
 * pops what it pushed at exit.
 */
export function writeMainKeyboardChange(
  stdout: TerminalLike = process.stdout
): void {
  const change = takeMainKeyboardChange();
  if (change && stdout?.isTTY) {
    stdout.write(change);
  }
}

/**
 * Only the Kitty flags of {@link restoreSuspendedTerminalState}, for an
 * editor hand-back that must encode keys again before input takes raw mode
 * back.
 */
export function restoreSuspendedKeyboard(
  stdout: TerminalLike = process.stdout
): void {
  keyboardSuspended = false;
  writeMainKeyboardChange(stdout);
}

/**
 * Undoes {@link takeScreenSuspend} for the Ctrl+Z or editor hand-back, on the
 * main screen and before the alternate screen is re-entered: the Kitty flags
 * the suspend popped live on the main screen's stack.
 */
export function restoreSuspendedTerminalState(
  params: RestoreInteractiveTerminalStateParams
): void {
  restoreSuspendedKeyboard(params.stdout);
  restoreInteractiveTerminalState(params);
}
export function isAlternateScreenActive(): boolean {
  return screenModes.alternateScreen;
}

function changeScreenModes(
  wanted: ScreenModes,
  clear: string,
  settleMainKeyboard: boolean
): string {
  wantedModes = wanted;
  if (suspended) return '';
  const { alternateScreen } = wanted;
  // Pushed flags stay counted after the protocol turns off; leaving pops them.
  const keyboard =
    alternateScreen &&
    wanted.keyboard &&
    (screenModes.keyboard || isKittyProtocolEnabled());
  const alternateScrollOff = alternateScreen && wanted.alternateScrollOff;
  let keyboardChange = '';
  if (keyboard !== screenModes.keyboard) {
    keyboardChange = keyboard
      ? ANSI.PUSH_KITTY_KEYBOARD
      : ANSI.POP_KITTY_KEYBOARD;
  }
  let scrollChange = '';
  if (alternateScrollOff !== screenModes.alternateScrollOff) {
    scrollChange = alternateScrollOff
      ? ANSI.DISABLE_ALTERNATE_SCROLL
      : ANSI.ENABLE_ALTERNATE_SCROLL;
  }
  const leaving = screenModes.alternateScreen && !alternateScreen;
  const entering = !screenModes.alternateScreen && alternateScreen;
  screenModes = { alternateScreen, keyboard, alternateScrollOff };
  if (leaving) {
    return (
      keyboardChange +
      ANSI.EXIT_ALTERNATE_SCREEN +
      scrollChange +
      (settleMainKeyboard ? takeMainKeyboardChange() : '') +
      clear
    );
  }
  return (
    (entering ? ANSI.ENTER_ALTERNATE_SCREEN : '') +
    clear +
    keyboardChange +
    scrollChange
  );
}

/**
 * Marks the terminal in `wanted` and returns only what changes it. `clear`
 * lands on the screen the change ends on. The alternate screen's keyboard
 * flags pop before leaving it and push after entering it; leaving it also
 * hands the wheel back to other full-screen programs.
 */
export function takeScreenModeChange(wanted: ScreenModes, clear = ''): string {
  return changeScreenModes(wanted, clear, true);
}

/**
 * Marks the alternate screen left and returns what leaves it, for a caller
 * that writes to the main screen before the exit restores everything else.
 */
export function takeAlternateScreenExit(): string {
  return takeScreenModeChange(MAIN_SCREEN_MODES);
}

/**
 * The devices of two terminal descriptors and of /dev/tty, or undefined when
 * an fstat fails. Inodes differ between handles to one Windows console, so
 * only devices are compared.
 */
function readTerminalDevices(
  first: number,
  second: number
): { first: number; second: number; alias: number | undefined } | undefined {
  try {
    return {
      first: fs.fstatSync(first).rdev,
      second: fs.fstatSync(second).rdev,
      alias: fs.statSync('/dev/tty', { throwIfNoEntry: false })?.rdev,
    };
  } catch {
    return undefined;
  }
}

/**
 * {@link takeAlternateScreenExit} for a caller that writes to stderr before
 * the exit restores the terminal on stdout, unless stderr is redirected or on
 * another terminal; then the exit stays with that restore. The main screen's
 * Kitty push or pop the exit settles is left to
 * {@link writeMainKeyboardChange} once the caller has written: stderr can be
 * /dev/tty on a terminal other than stdout's, which pops at exit.
 *
 * /dev/tty reaches the controlling terminal under its own device number, so
 * beside another device it may be stdout's terminal or not. The exit is then
 * written to stdout, which entered the alternate screen, before the caller's
 * line: a TTY write is synchronous where /dev/tty exists. Not knowing a
 * device, the two count as one terminal.
 */
export function takeAlternateScreenExitToStderr(): string {
  const { stdout, stderr } = process;
  if (!stderr.isTTY) return '';
  // A piped stdout can relay to stderr's terminal; only a TTY can be compared.
  const devices = stdout.isTTY
    ? readTerminalDevices(stdout.fd, stderr.fd)
    : undefined;
  if (devices && devices.first !== devices.second) {
    const behindAlias =
      devices.first === devices.alias || devices.second === devices.alias;
    if (!behindAlias) return '';
    const exit = changeScreenModes(MAIN_SCREEN_MODES, '', false);
    if (exit) stdout.write(exit);
    return '';
  }
  return changeScreenModes(MAIN_SCREEN_MODES, '', false);
}

/**
 * Turns the Kitty keyboard protocol on and returns the pushes for the screens
 * that want its flags: the alternate screen's at once when it is up and asks
 * for them, the main screen's once the terminal is on it.
 */
export function takeKeyboardProtocolOn(): string {
  if (isKittyProtocolEnabled()) return '';
  markKittyProtocolEnabled(true);
  return screenModes.alternateScreen
    ? takeScreenModeChange(wantedModes)
    : takeMainKeyboardChange();
}

/**
 * Turns the Kitty keyboard protocol off for good and returns the pops that
 * take back what this process pushed, each once. On the alternate screen it
 * pops that screen's flags, which are what encode keys there, and leaving
 * the screen pops the main screen's.
 */
export function takeKeyboardProtocolOff(): string {
  markKittyProtocolEnabled(false);
  keyboardSuspended = false;
  let alternatePop = '';
  if (screenModes.alternateScreen && screenModes.keyboard) {
    screenModes = { ...screenModes, keyboard: false };
    alternatePop = ANSI.POP_KITTY_KEYBOARD;
  }
  return alternatePop + takeMainKeyboardChange();
}

/**
 * Enables the protocol the startup probe found, and turns it off at
 * shutdown. Runs from the full app, after the terminal is claimed; the
 * ShutdownCoordinator import stays dynamic so this module can sit on the
 * pre-paint module graph without dragging the full runtime with it.
 */
export async function applyKittyProtocolIfSupported(): Promise<boolean> {
  if (!isKittyProtocolSupported()) return false;
  if (isKittyProtocolEnabled()) return true;

  await writeProtocolSequence(takeKeyboardProtocolOn());
  const { getShutdownCoordinator } =
    await import('@/utils/shutdownCoordinator');
  getShutdownCoordinator().registerHook(
    'kitty-protocol',
    () => writeProtocolSequence(takeKeyboardProtocolOff()),
    { priority: SHUTDOWN_HOOK_PRIORITY.KittyProtocol }
  );
  return true;
}

/**
 * Leaves the alternate screen and pops the main screen's Kitty flags for
 * Ctrl+Z, or for an editor with `recordOnly`: then screen requests are only
 * recorded until {@link takeScreenResume}. The flags come back with
 * {@link restoreSuspendedTerminalState}.
 */
export function takeScreenSuspend(recordOnly = false): string {
  const wanted = wantedModes;
  keyboardSuspended = true;
  const exit = takeAlternateScreenExit();
  wantedModes = wanted;
  suspended = recordOnly;
  return exit + takeMainKeyboardChange();
}

/**
 * Ends a suspend and puts back the screen last requested, also after a
 * SIGCONT with no suspend, which the terminal may have lost: enters it and
 * sets alternate scroll again. The alternate screen keeps its keyboard
 * stack, so flags marked pushed are not pushed twice.
 */
export function takeScreenResume(clear: string): string {
  suspended = false;
  if (!wantedModes.alternateScreen) return '';
  screenModes = {
    ...screenModes,
    alternateScreen: false,
    alternateScrollOff: false,
  };
  return takeScreenModeChange(wantedModes, clear);
}

/**
 * Why the terminal can't report the mouse, or undefined where it can. Never
 * in a dumb terminal, such as an Emacs shell buffer, or under GNU screen,
 * which doesn't pass SGR reports through. On native Windows only in Windows
 * Terminal and VS Code, which decode them over ConPTY; legacy conhost and
 * terminals we can't identify would echo the reports as text.
 * FACTORY_DISABLE_MOUSE turns it off in every terminal.
 */
export function getMouseReportingBlock(): MouseReportingBlock | undefined {
  if (getEnv().extras.disableMouse) return MouseReportingBlock.EnvOptOut;
  // TERM rather than the detected terminal, which can name an outer terminal
  // from the TERM_PROGRAM an Emacs shell buffer inherits.
  if (getProcessEnvironment().TERM === 'dumb') {
    return MouseReportingBlock.DumbTerminal;
  }
  // From the environment rather than the detected terminal, which prefers an
  // outer terminal's TERM_PROGRAM that screen passes through. tmux passes the
  // reports through, also when configured with a screen TERM.
  if (isGnuScreenSession(getProcessEnvironment())) {
    return MouseReportingBlock.GnuScreen;
  }
  if (process.platform !== 'win32') return undefined;
  const { name } = getTerminalInfo();
  return name === 'windows-terminal' || name === 'vscode'
    ? undefined
    : MouseReportingBlock.WindowsHost;
}

/** Whether the terminal can report the mouse; see {@link getMouseReportingBlock}. */
export function canUseMouseReporting(): boolean {
  return getMouseReportingBlock() === undefined;
}

/**
 * Adds a request and returns its release, which only the first call acts
 * on. `onChange` runs when the first request arrives and the last one leaves.
 */
function holdRequest(requests: Set<object>, onChange: () => void): () => void {
  const request = {};
  requests.add(request);
  if (requests.size === 1) onChange();
  return () => {
    if (requests.delete(request) && requests.size === 0) onChange();
  };
}

/**
 * Turns mouse reporting on for a full-screen surface until every surface
 * that asked releases it. Off by default everywhere else, so the terminal
 * keeps native selection and scrollback.
 */
export function holdMouseReporting(
  stdout: TerminalLike = process.stdout
): () => void {
  return holdRequest(mouseHolds, () => writeMouseReporting(stdout));
}

/**
 * Also reports motion with no button held while mouse reporting is on, for
 * pointer shapes over a surface's targets, until every surface that asked
 * releases it.
 */
export function holdMouseHoverReporting(
  stdout: TerminalLike = process.stdout
): () => void {
  return holdRequest(mouseHoverHolds, () => {
    if (mouseHolds.size > 0) writeMouseReporting(stdout);
  });
}

/**
 * What a suspend writes before the shell takes the terminal: the main
 * screen, the cursor, no Kitty key encoding, and no reports the shell would
 * read as typed text. {@link restoreSuspendedTerminalState} and
 * {@link takeScreenResume} undo it.
 */
export function takeSuspendTerminalState(): string {
  return (
    takeScreenSuspend() +
    ANSI.SHOW_CURSOR +
    ANSI.DISABLE_FOCUS_REPORTING +
    ANSI.DISABLE_COLOR_SCHEME_REPORTING +
    getMouseReportingOff() +
    takePointerShapeReset()
  );
}

/**
 * Off for the input modes the interactive surface turns on, apart from the
 * Kitty keyboard protocol: tmux's modified keys, focus, bracketed paste,
 * appearance and mouse reports.
 */
export function getInputModesOff(): string {
  return (
    (getProcessEnvironment().TMUX ? ANSI.DISABLE_XTERM_MODIFY_OTHER_KEYS : '') +
    ANSI.DISABLE_FOCUS_REPORTING +
    ANSI.DISABLE_BRACKETED_PASTE +
    ANSI.DISABLE_COLOR_SCHEME_REPORTING +
    // Unconditional: a crashed surface may have left it on.
    getMouseReportingOff()
  );
}

/**
 * Turns the input modes off on Windows before the UI's exit turns raw mode
 * off: ConPTY passes mode changes on to the terminal only while the console
 * takes VT input, which raw mode turns on. Turning raw mode back on for the
 * shell restore instead can hang the exit on a console read libuv cannot
 * cancel. The restore writes them again everywhere.
 */
export function writeInputModesOffBeforeUiExit(
  stdout: TerminalLike = process.stdout
): void {
  if (process.platform === 'win32' && stdout.isTTY) {
    stdout.write(getInputModesOff());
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
  // One write: a console write blocks until the console host takes it,
  // milliseconds apiece under Windows ConPTY, and every exit waits on this.
  const sequence = [
    exitAlternateScreen ? takeAlternateScreenExit() : '',
    ANSI.SHOW_CURSOR,
    getInputModesOff(),
    takePointerShapeReset(),
    takeKeyboardProtocolOff(),
  ].join('');
  // ConPTY drops mode changes once raw mode is off, so on Windows the write
  // starts while a caller that still holds raw mode has it on.
  const written =
    process.platform === 'win32'
      ? writeProtocolSequence(sequence, stdout)
      : undefined;

  try {
    if (setRawMode) {
      setRawMode(false);
    } else if (process.stdin.isTTY) {
      process.stdin.setRawMode?.(false);
    }
  } catch {
    // no-op
  }

  await (written ?? writeProtocolSequence(sequence, stdout));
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
 * cleanup, making the restart notice the last output the parent shows: only
 * the resume record's clear, which shows nothing, follows it.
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
