import ansiEscapes from 'ansi-escapes';

const ESC = '\x1b';
const CSI_CLEAR_SCROLLBACK = `${ESC}[3J`;
// iTerm-specific OSC sequence to clear scrollback buffer
// This bypasses the user's "Disable E3 scrollback clearing" preference
const ITERM_CLEAR_SCROLLBACK = `${ESC}]1337;ClearScrollback\x07`;

type PassthroughWrapper = (sequence: string) => string;

export function wrapTmuxPassthrough(sequence: string): string {
  return `${ESC}Ptmux;${sequence.replaceAll(ESC, `${ESC}${ESC}`)}${ESC}\\`;
}

export function wrapScreenPassthrough(sequence: string): string {
  return `${ESC}P${sequence}${ESC}\\`;
}

function getPassthroughWrapper(): PassthroughWrapper | null {
  if (process.env.TMUX) {
    return wrapTmuxPassthrough;
  }

  if (process.env.STY) {
    return wrapScreenPassthrough;
  }

  return null;
}

/**
 * Clears the visible screen while leaving the scrollback buffer intact.
 *
 * Every viewport row is erased in place (`ansiEscapes.eraseLines`, patched to
 * `EL0` from column 1 per row, walking up from the bottom row to home)
 * because each display-level erase costs the user their history somewhere:
 * `ESC[3J` (part of `ansiEscapes.clearTerminal`) erases the scrollback
 * outright; terminals implementing `scrollOnEraseInDisplay` (xterm.js in VS
 * Code, Windows Terminal) push the viewport into scrollback on `ESC[2J`; and
 * tmux, with its default `scroll-on-clear`, does the same for erase-down
 * issued from the home cell, so `CUP(1,1)` + `ESC[J` deposits a copy of the
 * viewport into history on every paint. Line erases and cursor motion never
 * scroll in any emulator. The per-row erase is `EL0` rather than `EL2`
 * because xterm and Ghostty keep a row's soft-wrap state through `EL2`: rows
 * the emulator reflowed on a resize would otherwise join with the rows
 * replayed over them (see `patches/ink++ansi-escapes` and
 * `apps/cli/patches/ansi-escapes`).
 *
 * `rows` is the live viewport height at the moment of writing; the anchor row
 * is absolute, so a stale value clamps rather than scrolls.
 *
 * This is the sequence for viewport-only paints: clears that leave the
 * committed Static transcript where it is (overlay open/close, post-auth and
 * mid-session trust-prompt cleanup, the SIGCONT pre-blank, the sync-editor
 * handoff). It still erases every viewport row, including rows the shell
 * wrote above the frame, so a hand-off from one live Ink frame to the next
 * (the startup trust gate) must not use it: the incoming Static commit
 * erases the outgoing frame relative to the cursor on its own. It
 * must never precede a full Static replay: the replay re-emits every
 * committed row, and rows the previous copy already pushed into scrollback
 * would survive above it, leaving two transcripts in the terminal. Full
 * replacements use {@link getExplicitClearTerminalSequence}.
 */
export function getClearTerminalSequence(rows: number | undefined): string {
  // A non-TTY reports no rows; one row is the smallest viewport.
  const viewportRows = rows !== undefined && rows > 0 ? rows : 1;
  return (
    ansiEscapes.cursorTo(0, viewportRows - 1) +
    ansiEscapes.eraseLines(viewportRows)
  );
}

/**
 * Live viewport height of the stream Ink renders into. Ink types that stream
 * as a plain `NodeJS.WritableStream`; only a TTY (or the early input shell's
 * bridge, which proxies the TTY's size) reports `rows`, read at call time so
 * it reflects the latest resize.
 */
export function getTerminalRows(
  stdout: NodeJS.WritableStream
): number | undefined {
  return 'rows' in stdout && typeof stdout.rows === 'number'
    ? stdout.rows
    : undefined;
}

/**
 * Clears the terminal screen and scrollback buffer.
 *
 * Two kinds of transition need it: a deliberate user clear (`/clear`, `/new`,
 * entering a full-screen experience) and a full transcript replacement, where
 * the app is about to replay the entire committed Static transcript (settled
 * width rebuild, surface handoff and restore, Mission Control exit, theme or
 * org-settings changes, a retracted streaming segment). Both must end with
 * exactly one transcript in the terminal, so both purge scrollback; a
 * replacement trades the pre-replay scrollback for a single, correctly laid
 * out copy. Per-event resize repaints, streaming, and height-only bursts
 * never emit this sequence.
 *
 * When running inside a multiplexer, also passes a scrollback-only clear
 * through to the outer terminal so the clear applies to the host terminal as
 * well, and bypasses iTerm's "Disable E3 scrollback clearing" preference (per
 * FAC-15042).
 */
export function getExplicitClearTerminalSequence(): string {
  const parts = [ansiEscapes.clearTerminal];
  const wrapPassthrough = getPassthroughWrapper();

  if (wrapPassthrough) {
    parts.push(wrapPassthrough(CSI_CLEAR_SCROLLBACK));
  }

  if (process.env.TERM_PROGRAM === 'iTerm.app') {
    parts.push(
      wrapPassthrough
        ? wrapPassthrough(ITERM_CLEAR_SCROLLBACK)
        : ITERM_CLEAR_SCROLLBACK
    );
  }

  return parts.join('');
}

export function clearTerminal(): void {
  process.stdout.write(getExplicitClearTerminalSequence());
}
