/**
 * Startup terminal capability probe, and whether the Kitty keyboard protocol
 * is on.
 *
 * One bounded query window asks for Kitty keyboard protocol flags, OSC 7501
 * (Program Status Protocol) support, Kitty graphics protocol support with
 * Unicode placeholders, the terminal's name and version (XTVERSION), and the
 * cell pixel size, fenced by a primary device attributes query. Terminals
 * answer in order, so every reply ahead of the DA reply belongs to this probe.
 *
 * Kitty support mirrors Google Gemini CLI's approach: detect once at startup,
 * then enable the protocol for zero‑config modified key handling on supported
 * terminals (Ghostty, iTerm2, WezTerm, Kitty, Alacritty, Foot, rio).
 *
 * Kitty spec: https://sw.kovidgoyal.net/kitty/keyboard-protocol/
 * Graphics spec: https://sw.kovidgoyal.net/kitty/graphics-protocol/
 * OSC 7501 spec: https://www.superlogical.com/rex/docs/build/program-status
 */

import { execFileSync } from 'node:child_process';

import { getEnv } from '@/environment';
import { wrapTmuxPassthrough } from '@/utils/clearTerminal';
import {
  BEL,
  ESC,
  OSC_PROGRAM_STATUS_PREFIX,
  OSC_PROGRAM_STATUS_QUERY,
  ST,
} from '@/utils/constants';
import { deferStartupWarning } from '@/utils/startupTrace';
import { expectTerminalReply } from '@/utils/terminalGiveBack';
import type {
  GraphicsCapability,
  TerminalIdentity,
  TerminalProbeReplies,
} from '@/utils/types';

// Primary DA reply (CSI ? <attrs> c): the fence that ends the probe.
const DEVICE_ATTRIBUTES_REPLY = new RegExp(`${ESC}\\[\\?([0-9;]*)c`);
// Kitty progressive enhancement reply: CSI ? <flags> u
const PROGRESSIVE_ENHANCEMENT_REPLY = new RegExp(`${ESC}\\[\\?[0-9]*u`);
const PROGRAM_STATUS_REPLY = new RegExp(
  `${OSC_PROGRAM_STATUS_PREFIX}\\?[ -~]*(?:${BEL}|${ESC}\\\\)`
);

const GRAPHICS_QUERY_IMAGE_ID = 31;
const PLACEHOLDER_QUERY_IMAGE_ID = 32;
// A 1x1 RGB transmit-only query; the terminal answers OK when it speaks the
// graphics protocol at all.
const GRAPHICS_QUERY = `${ESC}_Gi=${GRAPHICS_QUERY_IMAGE_ID},s=1,v=1,a=q,t=d,f=24;AAAA${ST}`;
// Feature query (kitty >= 0.50): the reply echoes the keys it supports, so a
// terminal that draws Unicode placeholders answers with U=1 in the echo.
const PLACEHOLDER_QUERY = `${ESC}_Ga=q,i=${PLACEHOLDER_QUERY_IMAGE_ID},e=T,U=1${ST}`;
const CELL_SIZE_QUERY = `${ESC}[16t`;
const TERMINAL_VERSION_QUERY = `${ESC}[>0q`;
const GRAPHICS_REPLY = new RegExp(
  `${ESC}_Gi=${GRAPHICS_QUERY_IMAGE_ID};OK${ESC}\\\\`
);
const PLACEHOLDER_REPLY = new RegExp(
  `${ESC}_Gi=${PLACEHOLDER_QUERY_IMAGE_ID}((?:,[A-Za-z]=[^,;]*)*);OK${ESC}\\\\`
);
// CSI 6 ; <height> ; <width> t
const CELL_SIZE_REPLY = new RegExp(`${ESC}\\[6;(\\d+);(\\d+)t`);
// DCS > | <name>(<version>) ST from kitty, DCS > | <name> <version> ST elsewhere
const TERMINAL_VERSION_REPLY = new RegExp(
  `${ESC}P>\\|([^ (${ESC}]+)[ (]?([0-9.]*)`
);

const DEFAULT_CELL_PIXELS = { width: 8, height: 16 } as const;
const NO_GRAPHICS: GraphicsCapability = {
  unicodePlaceholders: false,
  cellPixels: DEFAULT_CELL_PIXELS,
};
const NO_REPLIES: TerminalProbeReplies = {
  graphicsQueried: false,
  graphicsOk: false,
  placeholdersEchoed: false,
};
// Ghostty draws placeholders but does not answer feature queries
// (ghostty-org/ghostty#14843); kitty draws them from 0.28 and iTerm2 from
// 3.7.3. Keyed by the XTVERSION name: unlike TERM_PROGRAM or KITTY_PID, the
// terminal's own reply also reaches a CLI running over SSH.
const PLACEHOLDER_TERMINALS_WITHOUT_FEATURE_QUERY: Record<
  string,
  readonly number[] | undefined
> = {
  kitty: [0, 28, 0],
  ghostty: [],
  iTerm2: [3, 7, 3],
};
// libghostty-vt's default XTVERSION reply, shared by every app embedding it.
// Only herdr is known to draw the placeholders it accepts: its panes turn
// them into placements for its attached clients, and herdr 0.9.4+ answers
// the graphics query only while it draws pane images.
const EMBEDDED_GHOSTTY = 'libghostty';

let probeComplete = false;
let kittyProtocolSupported = false;
let protocolEnabled = false;
let programStatusSupported = false;
let graphicsCapability: GraphicsCapability = NO_GRAPHICS;
let graphicsPassthrough = false;
let probeReplies = NO_REPLIES;

export function versionAtLeast(
  version: string | undefined,
  minimum: readonly number[]
): boolean {
  if (minimum.length === 0) return true;
  if (!version) return false;
  const parts = version.split('.').map((part) => Number.parseInt(part, 10));
  for (let i = 0; i < minimum.length; i += 1) {
    const actual = Number.isFinite(parts[i]) ? parts[i] : 0;
    if (actual > minimum[i]) return true;
    if (actual < minimum[i]) return false;
  }
  return true;
}

function parseTerminalIdentity(replies: string): TerminalIdentity | undefined {
  const identity = TERMINAL_VERSION_REPLY.exec(replies);
  return identity ? { name: identity[1], version: identity[2] } : undefined;
}

function drawsPlaceholdersByIdentity(
  identity: TerminalIdentity | undefined
): boolean {
  if (!identity) return false;
  if (identity.name === EMBEDDED_GHOSTTY) return Boolean(process.env.HERDR_ENV);
  const minimum = PLACEHOLDER_TERMINALS_WITHOUT_FEATURE_QUERY[identity.name];
  return minimum !== undefined && versionAtLeast(identity.version, minimum);
}

function parseGraphicsCapability(
  replies: string,
  { graphicsOk, placeholdersEchoed, identity }: TerminalProbeReplies
): GraphicsCapability {
  const cellSize = CELL_SIZE_REPLY.exec(replies);
  const height = cellSize ? Number.parseInt(cellSize[1], 10) : 0;
  const width = cellSize ? Number.parseInt(cellSize[2], 10) : 0;
  return {
    unicodePlaceholders:
      graphicsOk &&
      (placeholdersEchoed || drawsPlaceholdersByIdentity(identity)),
    cellPixels:
      height > 0 && width > 0 ? { width, height } : DEFAULT_CELL_PIXELS,
  };
}

/**
 * Multiplexers re-encode or drop APC replies, and a false positive leaves
 * stray placeholder glyphs in the transcript, so no graphics query is sent
 * under one. They swallow OSC 22 pointer shapes too.
 */
export function isInsideMultiplexer(): boolean {
  return Boolean(process.env.TMUX || process.env.ZELLIJ || process.env.STY);
}

/**
 * Whether tmux passes graphics escapes and their replies to the outer
 * terminal: passthrough is allowed, this pane is the one shown (replies go to
 * the active pane), and the client takes the truecolor that carries image ids.
 */
function tmuxPassesGraphicsThrough(): boolean {
  try {
    const format =
      '#{&&:#{!=:#{allow-passthrough},off},#{&&:#{pane_active},#{&&:#{window_active},#{m:*RGB*,#{client_termfeatures}}}}}';
    return (
      execFileSync('tmux', ['display-message', '-p', format], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 500,
      }).trim() === '1'
    );
  } catch {
    return false;
  }
}

export function wrapGraphicsSequence(sequence: string): string {
  return graphicsPassthrough ? wrapTmuxPassthrough(sequence) : sequence;
}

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

/**
 * Records whether the Kitty keyboard protocol is on; the terminal-mode owner
 * in interactiveTerminalState writes its pushes and pops.
 */
export function markKittyProtocolEnabled(enabled: boolean): void {
  protocolEnabled = enabled;
}

/**
 * Detects Kitty keyboard protocol, OSC 7501 and graphics placeholder support
 * without enabling any of them. Must run before any Ink input UI mounts: the probe takes stdin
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

    const imagesEnabled = !getEnv().extras.disableInlineImages;
    graphicsPassthrough =
      imagesEnabled && Boolean(process.env.TMUX) && tmuxPassesGraphicsThrough();
    const queryGraphics =
      imagesEnabled && (!isInsideMultiplexer() || graphicsPassthrough);
    let checkFinished = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let finish: (replies: string, deviceAttributes?: string) => void;

    // Every reply ahead of the DA fence belongs to this probe.
    let batch = '';
    const reply = expectTerminalReply({
      input: stdin,
      timeoutMs,
      alwaysAnswered: true,
      parse: (sequence) => DEVICE_ATTRIBUTES_REPLY.exec(sequence)?.[1] ?? null,
      hear: (sequence, deviceAttributes) => {
        if (deviceAttributes === null) batch += sequence;
        // Framing preserves bytes; XTVERSION terminal names are UTF-8 text.
        else
          finish(
            Buffer.from(batch, 'latin1').toString('utf8'),
            deviceAttributes
          );
      },
    });

    finish = (replies, deviceAttributes): void => {
      if (checkFinished) return;
      checkFinished = true;
      if (timer) clearTimeout(timer);
      // A batch that timed out stays owed: its late DA1 still ends it.
      reply.close();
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
      probeReplies = {
        graphicsQueried: queryGraphics,
        deviceAttributes,
        identity: parseTerminalIdentity(replies),
        graphicsOk: GRAPHICS_REPLY.test(replies),
        placeholdersEchoed:
          PLACEHOLDER_REPLY.exec(replies)?.[1].split(',').includes('U=1') ??
          false,
      };
      graphicsCapability = queryGraphics
        ? parseGraphicsCapability(replies, probeReplies)
        : NO_GRAPHICS;
      probeComplete = true;
      resolve();
    };

    // Query Kitty flags, OSC 7501, graphics, cell size and terminal version,
    // then fence with primary DA
    try {
      if (wasPaused) {
        stdin.resume?.();
      }
      stdout.write('\u001b[?u');
      stdout.write(OSC_PROGRAM_STATUS_QUERY);
      if (queryGraphics) {
        stdout.write(wrapGraphicsSequence(GRAPHICS_QUERY));
        stdout.write(wrapGraphicsSequence(PLACEHOLDER_QUERY));
        stdout.write(wrapGraphicsSequence(CELL_SIZE_QUERY));
        stdout.write(wrapGraphicsSequence(TERMINAL_VERSION_QUERY));
      }
      // tmux answers a bare DA itself, ahead of the outer terminal's replies.
      stdout.write(wrapGraphicsSequence('\u001b[c'));
    } catch {
      reply.cancel();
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

export function getGraphicsCapability(): GraphicsCapability {
  return graphicsCapability;
}

/**
 * The startup probe's XTVERSION reply. Asked only outside multiplexers or
 * through tmux passthrough; unlike TERM_PROGRAM it also reaches SSH.
 */
export function getTerminalIdentity(): TerminalIdentity | undefined {
  return probeReplies.identity;
}

/** What the startup probe asked and heard back, for the capability log. */
export function getTerminalProbeReplies(): TerminalProbeReplies {
  return probeReplies;
}

/**
 * Whether the terminal left XTVERSION unanswered and called itself only a
 * VT100 (`?1;2c`) in its primary DA reply, as Terminal.app does; TERM_PROGRAM
 * doesn't cross SSH, so this is what names it there. Windows' ConPTY answers
 * the DA query itself (`?1;0c`) for whatever terminal is behind it, so that
 * reply names none. VS Code 1.107 and older (xterm.js 5) reply the same way
 * but take OSC 52; VS Code sets TERM_PROGRAM in its Remote-SSH terminals, so
 * that tells them apart. False unless the probe sent XTVERSION and the DA
 * reply came back in time.
 */
export function answersOnlyAsVt100(): boolean {
  const { graphicsQueried, identity, deviceAttributes } = probeReplies;
  return (
    graphicsQueried &&
    !identity &&
    deviceAttributes === '1;2' &&
    process.env.TERM_PROGRAM !== 'vscode'
  );
}

/** Sets probe results directly; tests use it in place of a terminal round trip. */
export function setTerminalCapabilitiesForTesting({
  kittyProtocol = false,
  programStatus = false,
  graphics = NO_GRAPHICS,
}: {
  kittyProtocol?: boolean;
  programStatus?: boolean;
  graphics?: GraphicsCapability;
}): void {
  probeComplete = true;
  kittyProtocolSupported = kittyProtocol;
  programStatusSupported = programStatus;
  graphicsCapability = graphics;
}
