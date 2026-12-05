import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  openSync,
  readlinkSync,
  readSync,
  writeSync,
} from 'node:fs';

/**
 * How long after a Ctrl+C is recognized the give-back may keep reading for a
 * reply still owed: every key read meanwhile is lost to the shell.
 */
const GIVE_BACK_CUTOFF_MS = 150;
const EMPTY_POLL_MS = 1;

/** The stream a detector reads its reply from while the boot tap does not. */
interface TerminalInput {
  on(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
  removeListener(
    event: 'data',
    listener: (chunk: Buffer | string) => void
  ): unknown;
}

interface OwedReply {
  /** On the `performance.now()` clock: when the query stops waiting. */
  readonly deadlineAt: number;
  /** The terminal answers it whatever it supports, even past the deadline. */
  readonly alwaysAnswered: boolean;
  readonly accept: (
    sequence: string,
    notify: boolean
  ) => 'answered' | 'late' | undefined;
}

const ESC = '\u001b';
const BEL = '\u0007';
const STRING_INTRODUCERS = ']P_^X';

/**
 * Feeds terminal input one character at a time and returns a whole escape
 * sequence (a CSI sequence, or a control string ended by BEL or ST) on its
 * last character, `undefined` otherwise. Text outside a sequence is never
 * kept, so each character joins at most one returned sequence. As in a
 * terminal's own parser, a C0 control inside a sequence neither joins nor
 * ends it, so a Ctrl+C typed while a reply is in flight leaves the reply
 * whole.
 */
function escapeSequenceSplitter(): (char: string) => string | undefined {
  let sequence = '';
  let state: 'text' | 'escape' | 'csi' | 'string' | 'stringEscape' = 'text';
  const restartAt = (char: string): void => {
    sequence = char === ESC ? ESC : '';
    state = char === ESC ? 'escape' : 'text';
  };
  const ended = (char: string): string => {
    const whole = sequence + char;
    restartAt('');
    return whole;
  };
  const feed = (char: string): string | undefined => {
    if (
      state !== 'text' &&
      char < ' ' &&
      char !== ESC &&
      !(char === BEL && state === 'string')
    ) {
      return undefined;
    }
    switch (state) {
      case 'text':
        restartAt(char);
        return undefined;
      case 'escape':
        if (char === '[') state = 'csi';
        else if (STRING_INTRODUCERS.includes(char)) state = 'string';
        else {
          restartAt(char);
          return undefined;
        }
        sequence += char;
        return undefined;
      case 'csi': {
        const code = char.charCodeAt(0);
        if (code >= 0x20 && code <= 0x3f) {
          sequence += char;
          return undefined;
        }
        if (code >= 0x40 && code <= 0x7e) return ended(char);
        restartAt(char);
        return undefined;
      }
      case 'string':
        if (char === BEL) return ended(char);
        if (char === ESC) state = 'stringEscape';
        sequence += char;
        return undefined;
      case 'stringEscape':
        if (char === '\\') return ended(char);
        // That ESC began a new sequence rather than ending the string.
        restartAt(ESC);
        return feed(char);
      default:
        return state satisfies never;
    }
  };
  return feed;
}

/**
 * The one reader of startup terminal replies. Every input byte from the first
 * query on passes through `nextSequence` once, in order, whichever query is
 * current, so a reply split across a query change still completes.
 */
const nextSequence = escapeSequenceSplitter();
/**
 * Queries written and not answered, oldest first. A closed query stays until
 * its late reply comes; a cancelled one is gone.
 */
const owedReplies = new Set<OwedReply>();
/** Open query windows by the stream they read, while the boot tap does not. */
const windows = new Map<TerminalInput, number>();
let tapFeeds = false;

/** A completed late fence, or the last live answer, ends the exit read. */
function acceptByte(char: string, notify: boolean): boolean {
  const sequence = nextSequence(char);
  if (sequence === undefined) return false;
  let answered = false;
  for (const owed of owedReplies) {
    const result = owed.accept(sequence, notify);
    if (result === undefined) continue;
    answered = true;
    if (!notify && result === 'late') return true;
  }
  return (
    !notify &&
    answered &&
    ![...owedReplies].some((owed) => owed.deadlineAt > performance.now())
  );
}

function hearInput(chunk: Buffer | string): void {
  const text = typeof chunk === 'string' ? chunk : chunk.toString('latin1');
  for (const char of text) acceptByte(char, true);
}

function listenTo(input: TerminalInput, listening: boolean): void {
  if (listening) input.on('data', hearInput);
  else input.removeListener('data', hearInput);
}

/**
 * Records a query about to be written to the terminal behind `input`, waited
 * for until `timeoutMs` from now. `parse` is the detector's grammar for one
 * escape sequence; every sequence the terminal sends while the query is owed
 * reaches `hear` with its parse, `null` for any other. `close` ends the
 * detector's wait, and its late reply still settles it; `cancel` also forgets
 * the reply. Set `alwaysAnswered` only for a query every terminal answers,
 * such as DA1: a Ctrl+C give-back then reads for its reply up to the cutoff,
 * past the deadline, rather than give a late reply to the shell.
 */
export function expectTerminalReply<T>({
  input,
  timeoutMs,
  parse,
  hear,
  alwaysAnswered = false,
}: {
  input: TerminalInput;
  timeoutMs: number;
  alwaysAnswered?: boolean;
  parse: (sequence: string) => T | null;
  hear: (sequence: string, reply: T | null) => void;
}): { close: () => void; cancel: () => void } {
  let closed = false;
  const owed: OwedReply = {
    deadlineAt: performance.now() + timeoutMs,
    alwaysAnswered,
    accept: (sequence, notify) => {
      const reply = parse(sequence);
      const late = closed;
      if (reply !== null) owedReplies.delete(owed);
      if (notify && !closed) hear(sequence, reply);
      if (reply !== null) return late ? 'late' : 'answered';
      return undefined;
    },
  };
  owedReplies.add(owed);
  const open = windows.get(input) ?? 0;
  windows.set(input, open + 1);
  if (open === 0 && !tapFeeds) listenTo(input, true);
  const close = (): void => {
    if (closed) return;
    closed = true;
    const left = windows.get(input)! - 1;
    if (left > 0) windows.set(input, left);
    else {
      windows.delete(input);
      if (!tapFeeds) listenTo(input, false);
    }
  };
  return {
    close,
    cancel: () => {
      owedReplies.delete(owed);
      close();
    },
  };
}

/**
 * The boot tap reads stdin from before the first query: it hands every chunk
 * it reads to `hear`, and calls `stop` once it no longer reads, which hands
 * any query still open back to its own stream.
 */
export function feedTerminalInput(): {
  hear: (chunk: Buffer) => void;
  stop: () => void;
} {
  tapFeeds = true;
  for (const input of windows.keys()) listenTo(input, false);
  return {
    hear: hearInput,
    stop: () => {
      if (!tapFeeds) return;
      tapFeeds = false;
      for (const input of windows.keys()) listenTo(input, true);
    },
  };
}

// macOS packs a device number as major * 2^24 + minor.
const MACOS_MINOR_SPAN = 2 ** 24;
const MACOS_PTY_MAJOR = 16;

/**
 * The name that opens stdin's tty, device `rdev`: procfs has it, and macOS,
 * which has no procfs, names a pty after its device's minor number.
 */
function stdinTtyName(stdinFd: number, rdev: number): string | undefined {
  if (process.platform !== 'darwin') {
    return readlinkSync(`/proc/self/fd/${stdinFd}`);
  }
  if (Math.floor(rdev / MACOS_MINOR_SPAN) !== MACOS_PTY_MAJOR) return undefined;
  return `/dev/ttys${String(rdev % MACOS_MINOR_SPAN).padStart(3, '0')}`;
}

/**
 * A private non-blocking descriptor for stdin's tty, for the caller to
 * close; `undefined` where stdin is no character device, the tty has no name
 * to open it by, or the name does not open the same file as stdin (a pty of
 * another devpts instance can have stdin's device number). Only a character
 * device is opened because a file or a FIFO has a name too, and its name
 * opens the same file. It is a reopen by name (as libuv does) so that its
 * `O_NONBLOCK` cannot leak to the shell sharing fd 0: `/dev/fd/N` would dup
 * the shared description, and `/dev/tty` cannot be checked against stdin.
 */
export function openStdinTtyNonBlocking(): number | undefined {
  const stdinFd = process.stdin.fd;
  let fd: number | undefined;
  try {
    const stdin = fstatSync(stdinFd);
    const name = stdin.isCharacterDevice()
      ? stdinTtyName(stdinFd, stdin.rdev)
      : undefined;
    if (name === undefined) return undefined;
    fd = openSync(
      name,
      fsConstants.O_RDONLY + fsConstants.O_NONBLOCK + fsConstants.O_NOCTTY
    );
    const opened = fstatSync(fd);
    if (opened.dev === stdin.dev && opened.ino === stdin.ino) return fd;
  } catch {
    // No name opens this tty: nothing can be read apart from stdin.
  }
  if (fd !== undefined) closeSync(fd);
  return undefined;
}

/**
 * Reads off the reply still owed when Ctrl+C was recognized at
 * `recognizedAt` (on the `performance.now()` clock), so the shell does not
 * read it as typed text. Does nothing unless a reply is owed. Reads until the
 * latest owed deadline, or for a query that is always answered until
 * `GIVE_BACK_CUTOFF_MS` after `recognizedAt`, and never past that cutoff.
 * `readAfterCtrlC`, the rest of the read that carried the Ctrl+C, and then the tty one byte at a time go through the same reader
 * that heard everything before the Ctrl+C. It stops on the last byte of the
 * first owed reply to complete: the current query's, or the late DA1 of a
 * capability batch that timed out. What the terminal sends after it stays
 * for the shell.
 */
function drainOwedBytes(recognizedAt: number, readAfterCtrlC: Buffer): void {
  // A reply every terminal sends can still be on its way past its deadline,
  // since startup can hold the event loop; one a terminal may never send would
  // only cost typed keys if the read waited past the deadline for it.
  const cutoffAt = recognizedAt + GIVE_BACK_CUTOFF_MS;
  const stopAt = Math.min(
    cutoffAt,
    Math.max(
      ...[...owedReplies].map((owed) =>
        owed.alwaysAnswered ? cutoffAt : owed.deadlineAt
      )
    )
  );
  if (performance.now() >= stopAt) return;
  for (const char of readAfterCtrlC.toString('latin1')) {
    if (acceptByte(char, false)) return;
  }
  const fd = openStdinTtyNonBlocking();
  if (fd === undefined) return;
  const byte = Buffer.alloc(1);
  const sleep = new Int32Array(new SharedArrayBuffer(4));
  try {
    for (let now = performance.now(); now < stopAt; now = performance.now()) {
      let read: number;
      try {
        read = readSync(fd, byte, 0, 1, null);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EAGAIN') return;
        Atomics.wait(sleep, 0, 0, Math.min(stopAt - now, EMPTY_POLL_MS));
        continue;
      }
      if (read === 0) return;
      if (acceptByte(String.fromCharCode(byte[0]!), false)) return;
    }
  } finally {
    closeSync(fd);
  }
}

const STDOUT_FD = 1;
const ignoreHangupDuringRead = (): void => {};

/**
 * Gives a terminal this process took back to the shell after the Ctrl+C
 * recognized at `recognizedAt`: writes `restore`, reads off any reply still
 * owed, starting with `readAfterCtrlC`, then leaves raw mode. The read comes
 * before raw mode goes off because a reply has no newline and canonical mode
 * keeps it in the line buffer for the shell. Everything here is synchronous, because
 * startup can hold the event loop for hundreds of milliseconds, and an exit
 * would wait on it.
 */
export function giveTerminalBack(
  restore: string,
  recognizedAt: number,
  readAfterCtrlC: Buffer
): void {
  try {
    // A paused tty must receive the restore when output resumes. The cutoff
    // limits reads only, never this write or the following line-mode reset.
    writeSync(STDOUT_FD, restore);
  } catch {
    // The terminal is already gone.
  }
  // Protect only the bounded read. The write above and the mode reset below
  // can wait on tty output and must retain the original SIGHUP disposition.
  const guardHangup = process.platform !== 'win32';
  if (guardHangup) process.on('SIGHUP', ignoreHangupDuringRead);
  try {
    drainOwedBytes(recognizedAt, readAfterCtrlC);
  } finally {
    if (guardHangup) process.off('SIGHUP', ignoreHangupDuringRead);
    process.stdin.setRawMode?.(false);
  }
}
