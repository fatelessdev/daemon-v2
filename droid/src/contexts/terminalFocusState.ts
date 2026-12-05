/**
 * Module-level terminal focus state written by whichever parser currently
 * owns stdin (the startup early-input parser, then KeypressProvider) and
 * read by downstream consumers like soundPlayer.
 *
 * Lives outside KeypressProvider.tsx so non-TUI code paths can read the
 * focus state without dragging ink (which KeypressProvider imports via
 * `useStdin`) into their import graph.
 */

let currentTerminalFocusState = true;
let lastFocusedAt: number | undefined;

export function getTerminalFocusState(): boolean {
  return currentTerminalFocusState;
}

/** When the terminal last went from unfocused to focused, by `performance.now()`. */
export function getTerminalFocusedAt(): number | undefined {
  return lastFocusedAt;
}

export function setTerminalFocusState(focused: boolean): void {
  if (focused && !currentTerminalFocusState) lastFocusedAt = performance.now();
  currentTerminalFocusState = focused;
}
