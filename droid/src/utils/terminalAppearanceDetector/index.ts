/**
 * Terminal appearance detector.
 *
 * Queries the terminal's actual background color via OSC 11 and computes
 * whether it is light or dark, falling back to the COLORFGBG env var when
 * the query times out. Used to auto-pick between factory-dark and
 * factory-light at startup so users running on a light Terminal.app or
 * iTerm2 profile get a readable TUI without enabling
 * overrideTerminalColors (which would mutate the user's terminal palette).
 *
 * NOTE: Must run AFTER the Kitty keyboard-protocol detector. Both use raw
 * mode + a one-shot stdin data listener, and concurrent runs would
 * interleave responses or have one consume the other's reply.
 */
import { getProcessEnvironment } from '@factory/runtime/environment';
import { getErrorKind } from '@factory/utils/errors/errorCode';

import { deferStartupWarning } from '@/utils/startupTrace';
import { TerminalAppearance } from '@/utils/terminalAppearanceDetector/enums';
import type {
  DetectOptions,
  DetectorStdin,
  DetectorStdout,
} from '@/utils/terminalAppearanceDetector/types';

const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const OSC_11_QUERY = `${ESC}]11;?${BEL}`;
// 500ms rather than the original 150ms: over kubectl exec / ssh the reply
// round-trips through the remote PTY and routinely lands after 150ms,
// which silently defaulted light-background users to the dark theme.
const DEFAULT_TIMEOUT_MS = 500;
const LUMA_LIGHT_THRESHOLD = 0.5;

/** Match `rgb:RRRR/GGGG/BBBB` (16-bit) or `rgb:RR/GG/BB` (8-bit). */
const OSC_11_RESPONSE = new RegExp(
  `${ESC}\\]11;rgb:([0-9a-fA-F]+)\\/([0-9a-fA-F]+)\\/([0-9a-fA-F]+)(?:${BEL}|${ESC}\\\\)`
);

let detectionPromise: Promise<TerminalAppearance> | undefined;

/** Convert a hex component (any width) to a normalized 0..1 value. */
function normalizeHexComponent(hex: string): number {
  const max = 16 ** hex.length - 1;
  return parseInt(hex, 16) / max;
}

/**
 * Relative luminance per WCAG 2.x. Inputs are 0..1 sRGB components.
 * https://www.w3.org/TR/WCAG21/#dfn-relative-luminance
 */
export function computeRelativeLuminance(
  r: number,
  g: number,
  b: number
): number {
  const f = (c: number) =>
    c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

/**
 * Parse an OSC 11 background-color response.
 * Returns the relative luminance, or null if the buffer doesn't contain a
 * valid response yet.
 */
export function parseOsc11Response(buffer: string): number | null {
  const match = OSC_11_RESPONSE.exec(buffer);
  if (!match) return null;
  const [, rHex, gHex, bHex] = match;
  return computeRelativeLuminance(
    normalizeHexComponent(rHex),
    normalizeHexComponent(gHex),
    normalizeHexComponent(bHex)
  );
}

/**
 * Heuristic fallback using the COLORFGBG env var.
 * Format is "fg;bg" (e.g. "15;0"). When bg is one of the bright slots (7
 * or 15) or "default", we treat the terminal as light; index 0/8 ⇒ dark.
 * Anything else returns Unknown so callers can fall back to dark.
 */
export function appearanceFromColorFgBg(
  value: string | undefined
): TerminalAppearance {
  if (!value) return TerminalAppearance.Unknown;
  const parts = value.split(';');
  if (parts.length < 2) return TerminalAppearance.Unknown;
  const bg = parts[parts.length - 1].trim();
  if (bg === 'default') return TerminalAppearance.Light;
  const idx = Number(bg);
  if (!Number.isFinite(idx)) return TerminalAppearance.Unknown;
  if (idx === 7 || idx === 15) return TerminalAppearance.Light;
  if (idx === 0 || idx === 8) return TerminalAppearance.Dark;
  return TerminalAppearance.Unknown;
}

function shouldSkipDetection(env: NodeJS.ProcessEnv): boolean {
  if (env.NO_COLOR) return true;
  if (env.FORCE_COLOR === '0') return true;
  // Most CI runners don't have a real terminal background; skip to avoid
  // the timeout cost.
  if (env.CI && env.CI !== 'false') return true;
  return false;
}

function queryViaOsc11(
  stdin: DetectorStdin,
  stdout: DetectorStdout,
  timeoutMs: number
): Promise<TerminalAppearance> {
  return new Promise((resolve) => {
    const originalRawMode = (stdin as { isRaw?: boolean }).isRaw;
    const wasPaused = stdin.isPaused?.() ?? false;
    if (!originalRawMode) {
      stdin.setRawMode?.(true);
    }

    let buffer = '';
    let finished = false;
    let listener: ((data: Buffer) => void) | null = null;
    let errorListener: ((error: Error) => void) | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const finish = (result: TerminalAppearance): void => {
      if (finished) return;
      finished = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (listener) {
        stdin.removeListener('data', listener);
        listener = null;
      }
      if (errorListener) {
        stdin.removeListener('error', errorListener);
        errorListener = null;
      }
      if (!originalRawMode) {
        try {
          stdin.setRawMode?.(false);
        } catch (error) {
          deferStartupWarning((warn) =>
            warn(
              '[TerminalAppearance] Failed to restore raw mode after detection',
              { reason: getErrorKind(error) }
            )
          );
        }
      }
      // A `data` listener still attached once the probe's own is gone belongs
      // to an owner that took the stream flowing while the reply was pending
      // (the startup shell mounts beside this probe); pausing would revoke
      // its input until the next owner resumed the stream.
      if (wasPaused && stdin.listenerCount('data') === 0) {
        try {
          stdin.pause?.();
        } catch (error) {
          deferStartupWarning((warn) =>
            warn('[TerminalAppearance] Failed to pause stdin after detection', {
              reason: getErrorKind(error),
            })
          );
        }
      }
      resolve(result);
    };

    listener = (data: Buffer): void => {
      buffer += data.toString('binary');
      const luma = parseOsc11Response(buffer);
      if (luma === null) return;
      finish(
        luma > LUMA_LIGHT_THRESHOLD
          ? TerminalAppearance.Light
          : TerminalAppearance.Dark
      );
    };
    errorListener = (error: Error) => {
      // A stdin stream error on a TTY is not an ordinary "terminal did not
      // answer" outcome; keep it distinguishable from the probe timeout.
      deferStartupWarning((warn) =>
        warn('[TerminalAppearance] stdin errored during OSC 11 detection', {
          reason: getErrorKind(error),
        })
      );
      finish(TerminalAppearance.Unknown);
    };

    stdin.on('data', listener);
    stdin.once?.('error', errorListener);

    try {
      if (wasPaused) {
        stdin.resume?.();
      }
      stdout.write(OSC_11_QUERY, (error) => {
        if (error) {
          deferStartupWarning((warn) =>
            warn('[TerminalAppearance] OSC 11 query write failed', {
              reason: getErrorKind(error),
            })
          );
          finish(TerminalAppearance.Unknown);
        }
      });
    } catch (error) {
      deferStartupWarning((warn) =>
        warn('[TerminalAppearance] OSC 11 query write threw', {
          reason: getErrorKind(error),
        })
      );
      finish(TerminalAppearance.Unknown);
      return;
    }

    if (finished) return;
    timer = setTimeout(() => finish(TerminalAppearance.Unknown), timeoutMs);
    timer.unref?.();
  });
}

async function runDetection(
  opts: DetectOptions = {}
): Promise<TerminalAppearance> {
  const stdin = opts.stdin ?? process.stdin;
  const stdout = opts.stdout ?? process.stdout;
  const env = opts.env ?? getProcessEnvironment();
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  // TODO(CLI-657 follow-up): Windows can't be auto-detected reliably with
  // OSC 11 today — legacy ConHost and most remote channels (SSH/RDP/SSM)
  // drop the reply before Node sees it, costing the full detection timeout
  // per startup for no benefit. Re-evaluate once we have a non-flaky Windows
  // signal (WT_SESSION-gated query, native Win32 console API, or a
  // DROID_TERMINAL_APPEARANCE env override).
  if (process.platform === 'win32') {
    return appearanceFromColorFgBg(env.COLORFGBG);
  }

  if (!stdin.isTTY || !stdout.isTTY) {
    return appearanceFromColorFgBg(env.COLORFGBG);
  }

  if (shouldSkipDetection(env)) {
    return appearanceFromColorFgBg(env.COLORFGBG);
  }

  const result = await queryViaOsc11(stdin, stdout, timeoutMs);
  if (
    result === TerminalAppearance.Light ||
    result === TerminalAppearance.Dark
  ) {
    return result;
  }

  return appearanceFromColorFgBg(env.COLORFGBG);
}

/**
 * Detects the terminal's appearance (light or dark).
 *
 * The first caller owns one process-wide query and every later caller joins
 * that same promise, including callers arriving after an Unknown result. The
 * canonical startup query therefore gets the full configured probe budget
 * without issuing a second OSC 11 write from main.
 *
 * Safe to call when stdin/stdout aren't TTYs — returns Unknown immediately.
 */
export function detectTerminalAppearance(
  opts: DetectOptions = {}
): Promise<TerminalAppearance> {
  detectionPromise ??= runDetection(opts);
  return detectionPromise;
}

/** For tests only — clear the cached result so subsequent calls re-detect. */
export function resetCachedAppearanceForTesting(): void {
  detectionPromise = undefined;
}
