/**
 * Pointer shapes (OSC 22) for full-screen surfaces that take the mouse.
 *
 * xterm introduced OSC 22 with X11 cursor-font names; kitty extended it with
 * CSS names, which Ghostty, foot and Konsole follow. iTerm2 takes X11 names
 * only and resets the pointer on any other. Only kitty answers a query, so the
 * dialect is chosen by the terminal's identity, and every other terminal gets
 * nothing: those checked drop OSC 22 silently, but tmux, screen and mosh
 * swallow it, and an unknown terminal could print it.
 *
 * kitty: https://sw.kovidgoyal.net/kitty/pointer-shapes/
 * xterm: https://invisible-island.net/xterm/ctlseqs/ctlseqs.html
 */

import { getEnv } from '@/environment';
import { PointerShape } from '@/utils/enums';
import {
  getTerminalIdentity,
  isInsideMultiplexer,
  versionAtLeast,
} from '@/utils/terminalCapabilityProbe';
import { getTerminalInfo } from '@/utils/terminalInfo';
import { throttle } from '@/utils/throttle';
import type { PointerShapeHover } from '@/utils/types';

type StdoutLike = {
  isTTY?: boolean;
  write: (text: string) => unknown;
};

const osc22 = (name: string): string => `\u001b]22;${name}\u001b\\`;

/** The sequence that puts the pointer in each shape, Default included. */
type PointerShapeDialect = Readonly<Record<PointerShape, string>>;

const CSS_DIALECT: PointerShapeDialect = {
  [PointerShape.Default]: osc22(''),
  [PointerShape.Pointer]: osc22('pointer'),
  [PointerShape.ColumnResize]: osc22('ew-resize'),
  [PointerShape.RowResize]: osc22('ns-resize'),
};
// Ghostty before 1.4 ignores the empty name; text is its usual I-beam, and
// 1.4+ then resets on the empty one.
const GHOSTTY_DIALECT: PointerShapeDialect = {
  ...CSS_DIALECT,
  [PointerShape.Default]: osc22('text') + osc22(''),
};
// xterm ignores the empty name and iTerm2 resets on any name it doesn't map,
// so xterm's own default comes first.
const X11_DIALECT: PointerShapeDialect = {
  [PointerShape.Default]: osc22('xterm') + osc22(''),
  [PointerShape.Pointer]: osc22('hand2'),
  [PointerShape.ColumnResize]: osc22('sb_h_double_arrow'),
  [PointerShape.RowResize]: osc22('sb_v_double_arrow'),
};

const ITERM2_MINIMUM = [3, 5];
const XTERM_MINIMUM = [367];
const KONSOLE_MINIMUM = [26, 4];
// KONSOLE_MINIMUM as KONSOLE_VERSION writes it.
const KONSOLE_FIRST_VERSION = 260400;

/** By XTVERSION name: the first version that takes these names. */
const DIALECTS_BY_IDENTITY: Record<
  string,
  { minimum: readonly number[]; dialect: PointerShapeDialect } | undefined
> = {
  kitty: { minimum: [0, 31], dialect: CSS_DIALECT },
  ghostty: { minimum: [], dialect: GHOSTTY_DIALECT },
  foot: { minimum: [1, 17], dialect: CSS_DIALECT },
  Konsole: { minimum: KONSOLE_MINIMUM, dialect: CSS_DIALECT },
  iTerm2: { minimum: ITERM2_MINIMUM, dialect: X11_DIALECT },
  XTerm: { minimum: XTERM_MINIMUM, dialect: X11_DIALECT },
};

// TERM carries no version, so kitty before 0.31 and foot before 1.17 pass
// here; they ignore the names.
function dialectFromEnvironment(): PointerShapeDialect | undefined {
  const term = process.env.TERM ?? '';
  const { name, version } = getTerminalInfo();
  if (name === 'ghostty' || term === 'xterm-ghostty') return GHOSTTY_DIALECT;
  if (name === 'iTerm.app') {
    return versionAtLeast(version, ITERM2_MINIMUM) ? X11_DIALECT : undefined;
  }
  if (name === 'kitty' || term === 'xterm-kitty') return CSS_DIALECT;
  if (term === 'foot' || term.startsWith('foot-')) return CSS_DIALECT;
  if (name === 'konsole') {
    return Number(version) >= KONSOLE_FIRST_VERSION ? CSS_DIALECT : undefined;
  }
  if (name === 'xterm') {
    const patch = /\((\d+)\)/.exec(version ?? '')?.[1];
    return versionAtLeast(patch, XTERM_MINIMUM) ? X11_DIALECT : undefined;
  }
  return undefined;
}

function resolveDialect(): PointerShapeDialect | undefined {
  if (getEnv().extras.disableMouse || isInsideMultiplexer()) return undefined;
  const identity = getTerminalIdentity();
  if (!identity) return dialectFromEnvironment();
  // An unknown reply may come from a host nested in a known terminal, such as
  // an editor's terminal, which inherits that terminal's TERM_PROGRAM.
  const known = DIALECTS_BY_IDENTITY[identity.name];
  return known && versionAtLeast(identity.version, known.minimum)
    ? known.dialect
    : undefined;
}

let resolvedDialect: PointerShapeDialect | undefined | null = null;
let currentShape = PointerShape.Default;
let leftoverResetTaken = false;
// A shape still waiting for its frame when a reset comes must not land after
// it: the reset may be a suspend, and the pointer is elsewhere after fg.
let resetCount = 0;

function getDialect(): PointerShapeDialect | undefined {
  if (resolvedDialect === null) resolvedDialect = resolveDialect();
  return resolvedDialect;
}

/**
 * Whether this terminal shows pointer shapes. Read after the startup probe,
 * which supplies the identity.
 */
export function supportsPointerShapes(): boolean {
  return getDialect() !== undefined;
}

/** Puts the pointer in `shape`, writing only when it changes. */
function writePointerShape(
  shape: PointerShape,
  stdout: StdoutLike = process.stdout
): void {
  const dialect = getDialect();
  if (!dialect || !stdout.isTTY || shape === currentShape) return;
  currentShape = shape;
  stdout.write(dialect[shape]);
}

/**
 * Marks the pointer default and returns what resets it, for a caller that
 * writes it with its other mode resets; empty when nothing changed it.
 */
export function takePointerShapeReset(): string {
  resetCount += 1;
  if (currentShape === PointerShape.Default) return '';
  currentShape = PointerShape.Default;
  return getDialect()?.[PointerShape.Default] ?? '';
}

/**
 * The reset, once per process where pointer shapes show, for the first
 * surface that shows them: nothing else resets a shape a killed process left.
 */
export function takeLeftoverPointerShapeReset(): string {
  if (leftoverResetTaken) return '';
  leftoverResetTaken = true;
  return getDialect()?.[PointerShape.Default] ?? '';
}

/**
 * Follows the shape under a hovering pointer. Terminals report hover once
 * per cell, faster than a frame, so a pass over several targets writes the
 * shape it ends on, not one per target.
 */
export function createPointerShapeHover(
  frameMs: number,
  stdout: StdoutLike = process.stdout
): PointerShapeHover {
  const apply = throttle((shape: PointerShape, resetsBefore: number) => {
    if (resetsBefore === resetCount) writePointerShape(shape, stdout);
  }, frameMs);
  let wanted = PointerShape.Default;
  return {
    update: (shape) => {
      // A suspend or exit resets the terminal's shape behind this one's back.
      if (shape === wanted && shape === currentShape) return;
      wanted = shape;
      apply(shape, resetCount);
    },
    reset: () => {
      wanted = PointerShape.Default;
      const reset = takePointerShapeReset();
      if (reset && stdout.isTTY) stdout.write(reset);
    },
  };
}

/** Forgets the resolved dialect and shape; tests change the terminal. */
export function resetPointerShapeStateForTesting(): void {
  resolvedDialect = null;
  currentShape = PointerShape.Default;
  leftoverResetTaken = false;
  resetCount = 0;
}
