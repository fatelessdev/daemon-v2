/**
 * Startup terminal capability probe, plus Kitty keyboard protocol control.
 *
 * One bounded query window asks for Kitty keyboard protocol flags and OSC 7501
 * (Program Status Protocol) support, fenced by a primary device attributes
 * query. Terminals answer in order, so every reply ahead of the DA reply
 * belongs to this probe.
 *
 * Kitty support mirrors Google Gemini CLI's approach: detect once at startup,
 * then enable the protocol for zero‑config modified key handling on supported
 * terminals (Ghostty, iTerm2, WezTerm, Kitty, Alacritty, Foot, rio).
 *
 * Kitty spec: https://sw.kovidgoyal.net/kitty/keyboard-protocol/
 * OSC 7501 spec: https://www.superlogical.com/rex/docs/build/program-status
 */

import {
  OSC_PROGRAM_STATUS_PREFIX,
  OSC_PROGRAM_STATUS_QUERY,
  SHUTDOWN_HOOK_PRIORITY,
} from '@/utils/constants';
import { deferStartupWarning } from '@/utils/startupTrace';

const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
// Primary DA reply (CSI ? <attrs> c): the fence that ends the probe.
const DEVICE_ATTRIBUTES_REPLY = new RegExp(`${ESC}\\[\\?[0-9;]*c`);
// Kitty progressive enhancement reply: CSI ? <flags> u
const PROGRESSIVE_ENHANCEMENT_REPLY = new RegExp(`${ESC}\\[\\?[0-9]*u`);
const PROGRAM_STATUS_REPLY = new RegExp(
  `${OSC_PROGRAM_STATUS_PREFIX}\\?[ -~]*(?:${BEL}|${ESC}\\\\)`
);

let probeComplete = false;
let kittyProtocolSupported = false;
let protocolEnabled = false;
let programStatusSupported = false;

type StdoutLike = {
  isTTY?: boolean;
  write: (text: string, callback?: () => void) => unknown;
};

type StdinLike = {
  isTTY?: boolean;
  isRaw?: boolean;
  setRawMode?: (enabled: boolean) => unknown;
  isPaused?: () => boolean;
  pause?: () => unknown;
  resume?: () => unknown;
  on: (event: 'data', listener: (data: Buffer) => void) => unknown;
  removeListener: (event: 'data', listener: (data: Buffer) => void) => unknown;
};

interface KittyProtocolWriteOptions {
  stdout?: StdoutLike;
}

interface DisableKittyProtocolOptions extends KittyProtocolWriteOptions {
  force?: boolean;
}

interface ProbeTerminalCapabilitiesOptions {
  stdin?: StdinLike;
  stdout?: StdoutLike;
  timeoutMs?: number;
}

export async function writeProtocolSequence(
  sequence: string,
  stdout: StdoutLike = process.stdout
): Promise<void> {
  if (!stdout.isTTY) {
    return;
  }

  await new Promise<void>((resolve) => {
    const timeout = setTimeout(resolve, 25);
    timeout.unref?.();

    stdout.write(sequence, () => {
      clearTimeout(timeout);
      resolve();
    });
  });
}

export async function enableKittyProtocol({
  stdout,
}: KittyProtocolWriteOptions = {}): Promise<void> {
  protocolEnabled = true;
  await writeProtocolSequence('\u001b[>1u', stdout);
}

/**
 * Marks the Kitty keyboard protocol off and returns the sequence that pops
 * it, for a caller that writes it along with its other mode resets.
 */
export function takeKittyProtocolPop(): string {
  protocolEnabled = false;
  return '\u001b[<u';
}

export async function disableKittyProtocol({
  force = false,
  stdout,
}: DisableKittyProtocolOptions = {}): Promise<void> {
  if (!force && !protocolEnabled) {
    return;
  }

  await writeProtocolSequence(takeKittyProtocolPop(), stdout);
}

/**
 * Detects Kitty keyboard protocol and OSC 7501 support without enabling
 * either. Must run before any Ink input UI mounts: the probe takes stdin
 * raw-mode ownership for its bounded query window.
 */
export async function probeTerminalCapabilities({
  stdin = process.stdin,
  stdout = process.stdout,
  timeoutMs = 150,
}: ProbeTerminalCapabilitiesOptions = {}): Promise<void> {
  if (probeComplete) return;

  return new Promise((resolve) => {
    if (!stdin.isTTY || !stdout.isTTY) {
      probeComplete = true;
      resolve();
      return;
    }

    const originalRawMode = stdin.isRaw;
    const wasPaused = stdin.isPaused?.() ?? false;
    if (!originalRawMode) {
      // Enable raw mode to receive immediate key responses
      stdin.setRawMode?.(true);
    }

    let responseBuffer = '';
    let checkFinished = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let finish: (replies: string) => void;

    const handleData = (data: Buffer) => {
      responseBuffer += data.toString();
      const fence = DEVICE_ATTRIBUTES_REPLY.exec(responseBuffer);
      if (!fence) return;
      finish(responseBuffer.slice(0, fence.index));
    };

    finish = (replies: string): void => {
      if (checkFinished) return;
      checkFinished = true;
      if (timer) clearTimeout(timer);
      stdin.removeListener('data', handleData);
      if (!originalRawMode) {
        try {
          stdin.setRawMode?.(false);
        } catch (error) {
          deferStartupWarning((warn) =>
            warn(
              '[terminal-capability-probe] Failed to restore stdin raw mode',
              {
                error,
              }
            )
          );
        }
      }
      if (wasPaused) {
        try {
          stdin.pause?.();
        } catch (error) {
          deferStartupWarning((warn) =>
            warn('[terminal-capability-probe] Failed to restore paused stdin', {
              error,
            })
          );
        }
      }
      kittyProtocolSupported = PROGRESSIVE_ENHANCEMENT_REPLY.test(replies);
      programStatusSupported = PROGRAM_STATUS_REPLY.test(replies);
      probeComplete = true;
      resolve();
    };

    stdin.on('data', handleData);

    // Query Kitty flags and OSC 7501 support, then fence with primary DA
    try {
      if (wasPaused) {
        stdin.resume?.();
      }
      stdout.write('\u001b[?u');
      stdout.write(OSC_PROGRAM_STATUS_QUERY);
      stdout.write('\u001b[c');
    } catch {
      finish('');
      return;
    }

    if (checkFinished) return;
    timer = setTimeout(() => finish(''), timeoutMs);
    timer.unref?.();
  });
}

export function isKittyProtocolEnabled(): boolean {
  return protocolEnabled;
}

export function isKittyProtocolSupported(): boolean {
  return kittyProtocolSupported;
}

export function isProgramStatusSupported(): boolean {
  return programStatusSupported;
}

/** Sets probe results directly; tests use it in place of a terminal round trip. */
export function setTerminalCapabilitiesForTesting({
  kittyProtocol = false,
  programStatus = false,
}: {
  kittyProtocol?: boolean;
  programStatus?: boolean;
}): void {
  probeComplete = true;
  kittyProtocolSupported = kittyProtocol;
  programStatusSupported = programStatus;
}

/**
 * Enables the protocol the startup probe found and installs shutdown
 * ownership. Runs from the full app, after the terminal is claimed; the
 * ShutdownCoordinator import stays dynamic so the probe above can sit on the
 * pre-paint module graph without dragging the full runtime with it.
 */
export async function applyKittyProtocolIfSupported(): Promise<boolean> {
  if (!kittyProtocolSupported) return false;
  if (protocolEnabled) return true;

  await enableKittyProtocol();
  const { getShutdownCoordinator } =
    await import('@/utils/shutdownCoordinator');
  getShutdownCoordinator().registerHook(
    'kitty-protocol',
    async () => {
      await disableKittyProtocol({ force: true });
    },
    { priority: SHUTDOWN_HOOK_PRIORITY.KittyProtocol }
  );
  return true;
}
