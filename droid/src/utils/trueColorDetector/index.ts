/**
 * True-color (24-bit) support detector.
 *
 * chalk — and Ink's bundled copy of chalk — pick a color depth purely from
 * env inference (FORCE_COLOR > COLORTERM > TERM). Remote channels like
 * `kubectl exec` and bare ssh strip TERM_PROGRAM/COLORTERM and often leave
 * TERM=xterm, so chalk falls back to 16 colors and quantizes every themed
 * hex color even though the underlying emulator renders 24-bit SGR
 * perfectly. This module asks the terminal directly instead: set a
 * sentinel 24-bit background color, request the SGR state back via DECRQSS
 * (DCS $ q m ST), and check whether the sentinel survived the round trip.
 * Terminals that can't represent 24-bit color either don't answer DECRQSS
 * or echo a reply without the sentinel, so the timeout path preserves
 * today's conservative behavior.
 *
 * NOTE: Must finish BEFORE `entrypoints/tui/run.js` is imported so the first
 * render uses the detected color level. Running pre-import also guarantees it
 * cannot interleave with the Kitty protocol and terminal appearance detectors,
 * which share the same raw-mode + one-shot stdin listener pattern.
 */
import { getProcessEnvironment } from '@factory/runtime/environment';
import { getErrorKind } from '@factory/utils/errors/errorCode';

import { deferStartupWarning } from '@/utils/startupTrace';
import type {
  TrueColorDetectOptions,
  TrueColorForceOptions,
} from '@/utils/trueColorDetector/types';

const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
/** Sentinel 24-bit background; reset immediately after the probe. */
const SENTINEL_SGR = `${ESC}[48;2;1;2;3m`;
const SGR_RESET = `${ESC}[0m`;
/** DECRQSS request for the current SGR state. */
const DECRQSS_SGR_QUERY = `${ESC}P$qm${ESC}\\`;
const DEFAULT_TIMEOUT_MS = 500;

/**
 * DECRQSS reply: DCS Ps $ r <payload> ST (BEL accepted for robustness).
 * The validity digit Ps is inconsistent across emulators (xterm
 * historically inverted 0/1), so accept both and rely on the sentinel.
 */
const DECRQSS_RESPONSE = new RegExp(
  `${ESC}P[01]\\$r([\\s\\S]*?)(?:${ESC}\\\\|${BEL})`
);
/** Matches `48;2;1;2;3` and the colon form `48:2::1:2:3` (with colorspace). */
const TRUECOLOR_SENTINEL = /48[:;]2[:;]{1,2}1[:;]2[:;]3/;

let cachedResult: boolean | null = null;

/**
 * Parse a DECRQSS SGR response.
 * Returns true when the sentinel 24-bit color survived the round trip,
 * false for a well-formed reply without it, or null if the buffer doesn't
 * contain a complete response yet.
 */
export function parseDecrqssSgrResponse(buffer: string): boolean | null {
  const match = DECRQSS_RESPONSE.exec(buffer);
  if (!match) return null;
  return TRUECOLOR_SENTINEL.test(match[1]);
}

function shouldSkipProbe(env: NodeJS.ProcessEnv): boolean {
  // Explicit user overrides win — never fight NO_COLOR / FORCE_COLOR.
  if (env.NO_COLOR) return true;
  if (env.FORCE_COLOR !== undefined) return true;
  if (env.DROID_DISABLE_TRUECOLOR_PROBE) return true;
  if (env.CI && env.CI !== 'false') return true;
  return false;
}

function queryViaDecrqss(
  stdin: NonNullable<TrueColorDetectOptions['stdin']>,
  stdout: NonNullable<TrueColorDetectOptions['stdout']>,
  timeoutMs: number
): Promise<boolean> {
  return new Promise((resolve) => {
    const originalRawMode = (stdin as { isRaw?: boolean }).isRaw;
    if (!originalRawMode) {
      stdin.setRawMode?.(true);
    }
    // An explicitly paused stdin (the boot input tap releases it that way on
    // the no-shell path) does not re-enter flowing mode when a 'data'
    // listener attaches, so the DECRQSS reply would never be delivered.
    // Resume for the probe window and restore the paused state on finish.
    const originalPaused = stdin.isPaused?.() ?? false;

    let buffer = '';
    let finished = false;
    let listener: ((data: Buffer) => void) | null = null;

    const finish = (result: boolean): void => {
      if (finished) return;
      finished = true;
      if (listener) {
        stdin.removeListener('data', listener);
        listener = null;
      }
      if (originalPaused) {
        stdin.pause?.();
      }
      try {
        stdout.write(SGR_RESET);
      } catch {
        // stdout may be closed; nothing to reset in that case
      }
      if (!originalRawMode) {
        stdin.setRawMode?.(false);
      }
      resolve(result);
    };

    listener = (data: Buffer): void => {
      buffer += data.toString('binary');
      const supported = parseDecrqssSgrResponse(buffer);
      if (supported === null) return;
      finish(supported);
    };

    stdin.on('data', listener);
    if (originalPaused) {
      stdin.resume?.();
    }

    try {
      stdout.write(`${SENTINEL_SGR}${DECRQSS_SGR_QUERY}`);
    } catch (error) {
      // A failed probe write on a TTY is not the ordinary "terminal did not
      // answer" outcome; keep it distinguishable from the probe timeout.
      deferStartupWarning((warn) =>
        warn('[TrueColor] DECRQSS probe write failed', {
          reason: getErrorKind(error),
        })
      );
      finish(false);
      return;
    }

    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref?.();
  });
}

/**
 * Probes whether the terminal honors 24-bit SGR sequences.
 * Result is cached for the process lifetime.
 *
 * Safe to call when stdin/stdout aren't TTYs — returns false immediately.
 */
export async function detectTrueColorSupport(
  opts: TrueColorDetectOptions = {}
): Promise<boolean> {
  if (cachedResult !== null) return cachedResult;

  const stdin = opts.stdin ?? process.stdin;
  const stdout = opts.stdout ?? process.stdout;
  const env = opts.env ?? getProcessEnvironment();
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  // supports-color already handles modern Windows terminals, and legacy
  // ConHost/remote channels drop DCS replies (same constraint as the OSC 11
  // appearance detector).
  if (process.platform === 'win32') {
    cachedResult = false;
    return cachedResult;
  }

  if (!stdin.isTTY || !stdout.isTTY) {
    cachedResult = false;
    return cachedResult;
  }

  if (shouldSkipProbe(env)) {
    cachedResult = false;
    return cachedResult;
  }

  cachedResult = await queryViaDecrqss(stdin, stdout, timeoutMs);
  return cachedResult;
}

/**
 * When the env would leave chalk at 16 colors but the terminal provably
 * honors 24-bit SGR, force truecolor in root Chalk and Ink, then keep
 * FORCE_COLOR=3 through the deferred TUI import.
 *
 * `forced` reports whether 24-bit color was actually forced so the startup
 * probe operation can record its outcome. `restore` resets FORCE_COLOR —
 * call it right after the dynamic import so spawned child processes don't
 * inherit forced color. Never throws; any failure leaves color handling
 * unchanged.
 */
export async function applyTrueColorForce(
  opts: TrueColorForceOptions = {}
): Promise<{ forced: boolean; restore: () => void }> {
  const env = opts.env ?? getProcessEnvironment();

  try {
    if (shouldSkipProbe(env)) return { forced: false, restore: () => {} };

    const { default: chalk } = await import('chalk');
    // Level 2 (256-color) approximations of the themes are visually fine;
    // only probe when chalk resolved to 16 colors or fewer so healthy
    // terminals never pay the probe timeout.
    if (chalk.level >= 2) return { forced: false, restore: () => {} };

    const supported = await detectTrueColorSupport(opts);
    if (!supported) return { forced: false, restore: () => {} };

    const { setColorLevel } = await import('ink');
    const priorForceColor = env.FORCE_COLOR;
    env.FORCE_COLOR = '3';
    chalk.level = 3;
    setColorLevel(3);
    let restored = false;
    const restore = () => {
      if (restored) return;
      restored = true;
      if (priorForceColor === undefined) {
        delete env.FORCE_COLOR;
      } else {
        env.FORCE_COLOR = priorForceColor;
      }
    };
    opts.onForceApplied?.(restore);
    return { forced: true, restore };
  } catch {
    return { forced: false, restore: () => {} };
  }
}

/** For tests only — clear the cached result so subsequent calls re-detect. */
export function resetCachedTrueColorForTesting(): void {
  cachedResult = null;
}
