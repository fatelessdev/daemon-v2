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
import {
  appearanceFromLuminance,
  parseOsc11Response,
} from '@/utils/terminalAppearanceDetector/backgroundColor';
import { OSC_11_QUERY } from '@/utils/terminalAppearanceDetector/constants';
import { TerminalAppearance } from '@/utils/terminalAppearanceDetector/enums';
import type {
  DetectOptions,
  DetectorStdin,
  DetectorStdout,
} from '@/utils/terminalAppearanceDetector/types';
import { expectTerminalReply } from '@/utils/terminalGiveBack';

// 500ms rather than the original 150ms: over kubectl exec / ssh the reply
// round-trips through the remote PTY and routinely lands after 150ms,
// which silently defaulted light-background users to the dark theme.
const DEFAULT_TIMEOUT_MS = 500;

let detectionPromise: Promise<TerminalAppearance> | undefined;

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

    let finished = false;
    let errorListener: ((error: Error) => void) | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let reply: ReturnType<typeof expectTerminalReply>;

    const finish = (result: TerminalAppearance): void => {
      if (finished) return;
      finished = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      reply.cancel();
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
      // A `data` listener still attached once the reply's reader is gone
      // belongs to an owner that took the stream flowing while the reply was
      // pending (the startup shell mounts beside this probe); pausing would
      // revoke its input until the next owner resumed the stream.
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

    reply = expectTerminalReply({
      input: stdin,
      timeoutMs,
      parse: parseOsc11Response,
      hear: (_sequence, luma) => {
        if (luma !== null) finish(appearanceFromLuminance(luma));
      },
    });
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
