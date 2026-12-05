import { TerminalAppearance } from '@/utils/terminalAppearanceDetector/enums';
import type { KnownTerminalAppearance } from '@/utils/terminalAppearanceDetector/types';

const ESC = '\x1b';
const BEL = '\x07';
const LUMA_LIGHT_THRESHOLD = 0.5;

/** `11;rgb:RRRR/GGGG/BBBB` (16-bit) or `11;rgb:RR/GG/BB` (8-bit). */
const OSC_11_RGB = '11;rgb:([0-9a-fA-F]+)\\/([0-9a-fA-F]+)\\/([0-9a-fA-F]+)';
/** A reply body without its introducer or terminator, as the input decoder frames it. */
const OSC_11_BODY = new RegExp(`^${OSC_11_RGB}$`);
/** A whole reply anywhere in a raw read buffer. */
const OSC_11_RESPONSE = new RegExp(
  `${ESC}\\]${OSC_11_RGB}(?:${BEL}|${ESC}\\\\)`
);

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

function luminanceFromRgbMatch([, rHex, gHex, bHex]: RegExpExecArray): number {
  return computeRelativeLuminance(
    normalizeHexComponent(rHex),
    normalizeHexComponent(gHex),
    normalizeHexComponent(bHex)
  );
}

export function appearanceFromLuminance(luma: number): KnownTerminalAppearance {
  return luma > LUMA_LIGHT_THRESHOLD
    ? TerminalAppearance.Light
    : TerminalAppearance.Dark;
}

/**
 * Parse an OSC 11 background-color response.
 * Returns the relative luminance, or null if the buffer doesn't contain a
 * valid response yet.
 */
export function parseOsc11Response(buffer: string): number | null {
  const match = OSC_11_RESPONSE.exec(buffer);
  return match ? luminanceFromRgbMatch(match) : null;
}

/** The appearance an OSC 11 reply body reports, or undefined for any other OSC body. */
export function appearanceFromOsc11Body(
  body: string
): KnownTerminalAppearance | undefined {
  const match = OSC_11_BODY.exec(body);
  return match
    ? appearanceFromLuminance(luminanceFromRgbMatch(match))
    : undefined;
}
