import { execFileSync } from 'node:child_process';

import chalk from 'chalk';

import { BEL, C1_OSC8, C1_ST, ESC, OSC8 } from '@/utils/constants';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';

const SUPPORTED_TERM_PROGRAMS = new Set([
  'iterm.app',
  'vscode',
  'warpterminal',
  'ghostty',
  'herdr',
]);

const TMUX_MIN_OSC8_VERSION = { major: 3, minor: 4 };

let cachedSupportsTerminalHyperlinks: boolean | null = null;

function cacheHyperlinkSupport(value: boolean): boolean {
  cachedSupportsTerminalHyperlinks = value;
  return value;
}

function normalizeEnvValue(value: string | undefined): string {
  return value?.trim().toLowerCase() ?? '';
}

function parseForceHyperlinkValue(value: string | undefined): boolean | null {
  const normalized = normalizeEnvValue(value);
  if (!normalized) return null;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  return null;
}

function stripControlCharacters(value: string): string {
  let result = '';
  for (const char of value) {
    const code = char.charCodeAt(0);
    if ((code >= 0 && code <= 31) || (code >= 127 && code <= 159)) {
      continue;
    }

    result += char;
  }

  return result;
}

/**
 * tmux >= 3.4 parses OSC 8 but forwards it only to clients whose terminal it
 * knows supports links (the `hyperlinks` terminal feature). For any other
 * client it silently drops the link and leaves an unclickable label, so the
 * plain-URL fallback is the only form the outer terminal can still open.
 */
function tmuxClientHasHyperlinksFeature(): boolean {
  try {
    const features = execFileSync(
      'tmux',
      ['display-message', '-p', '#{client_termfeatures}'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 500 }
    );
    return features.trim().split(',').includes('hyperlinks');
  } catch {
    return false;
  }
}

function tmuxSupportsHyperlinks(): boolean {
  // tmux only overrides TERM_PROGRAM from 3.2 onward, so anything else here is
  // the outer terminal leaking through an older tmux that strips OSC 8.
  if (normalizeEnvValue(process.env.TERM_PROGRAM) !== 'tmux') return false;

  const version = /^(\d+)\.(\d+)/.exec(
    normalizeEnvValue(process.env.TERM_PROGRAM_VERSION)
  );
  if (!version) return false;

  const major = Number(version[1]);
  const parsesOsc8 =
    major === TMUX_MIN_OSC8_VERSION.major
      ? Number(version[2]) >= TMUX_MIN_OSC8_VERSION.minor
      : major > TMUX_MIN_OSC8_VERSION.major;

  return parsesOsc8 && tmuxClientHasHyperlinksFeature();
}

export function supportsTerminalHyperlinks(): boolean {
  if (cachedSupportsTerminalHyperlinks !== null) {
    return cachedSupportsTerminalHyperlinks;
  }

  const forcedSupport = parseForceHyperlinkValue(process.env.FORCE_HYPERLINK);
  if (forcedSupport !== null) {
    return cacheHyperlinkSupport(forcedSupport);
  }

  if (!process.stdout.isTTY || !process.stdin.isTTY) {
    return cacheHyperlinkSupport(false);
  }

  const term = normalizeEnvValue(process.env.TERM);
  if (!term || term === 'dumb') {
    return cacheHyperlinkSupport(false);
  }

  if (process.env.CI && !process.env.GITHUB_ACTIONS) {
    return cacheHyperlinkSupport(false);
  }

  if (process.env.STY) {
    return cacheHyperlinkSupport(false);
  }

  if (process.env.TMUX) {
    return cacheHyperlinkSupport(tmuxSupportsHyperlinks());
  }

  const termProgram = normalizeEnvValue(process.env.TERM_PROGRAM);
  if (SUPPORTED_TERM_PROGRAMS.has(termProgram)) {
    return cacheHyperlinkSupport(true);
  }

  if (
    term.includes('kitty') ||
    term.includes('wezterm') ||
    term.includes('ghostty')
  ) {
    return cacheHyperlinkSupport(true);
  }

  if (process.env.KITTY_WINDOW_ID || process.env.WEZTERM_EXECUTABLE) {
    return cacheHyperlinkSupport(true);
  }

  if (process.env.WT_SESSION) {
    return cacheHyperlinkSupport(true);
  }

  const vteVersion = Number(process.env.VTE_VERSION);
  if (!Number.isNaN(vteVersion) && vteVersion >= 5000) {
    return cacheHyperlinkSupport(true);
  }

  return cacheHyperlinkSupport(false);
}

export function sanitizeHyperlinkUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;

  const sanitized = stripControlCharacters(raw).trim();
  if (!sanitized) return null;

  try {
    const parsed = new URL(sanitized);
    if (
      parsed.protocol !== 'http:' &&
      parsed.protocol !== 'https:' &&
      parsed.protocol !== 'file:'
    ) {
      return null;
    }

    return parsed.toString();
  } catch {
    return null;
  }
}

export function makeHyperlink(label: string, url: string): string {
  const sanitizedUrl = sanitizeHyperlinkUrl(url);
  if (!sanitizedUrl || !supportsTerminalHyperlinks()) return label;

  // Emitted raw rather than through ansi-escapes, which wraps OSC 8 in a tmux
  // DCS passthrough. Passthrough is opt-in (allow-passthrough is off by
  // default) and hides the link from tmux itself, whereas tmux >= 3.4 parses
  // OSC 8 natively and re-emits it on redraw. Terminals draw OSC 8 text
  // like any other, so the underline is what marks it as clickable.
  return `${OSC8};${sanitizedUrl}${BEL}${chalk.underline(label)}${OSC8};${BEL}`;
}

/**
 * A link to a URL the CLI didn't write, labelled with that URL less any
 * terminal controls it carries. `makeHyperlink` takes labels already styled,
 * so it can't strip them itself.
 */
export function makeUrlHyperlink(url: string): string {
  return makeHyperlink(
    sanitizeTerminalDisplayText(url, { stripSgr: true }),
    url
  );
}

export function resetHyperlinkSupportCacheForTesting(): void {
  cachedSupportsTerminalHyperlinks = null;
}

const BARE_URL_PATTERN = /https?:\/\/[^\s<>"'`]+/g;
const TRAILING_URL_PUNCTUATION = /[.,;:!?]$/;
const URL_BRACKET_PAIRS: Readonly<Record<string, string>> = {
  ')': '(',
  ']': '[',
  '}': '{',
};

/**
 * A bare URL without the punctuation after it: sentence marks, and closing
 * brackets the URL never opened, so `(https://x.org/A_(b))` keeps `A_(b)`.
 */
function trimBareUrl(url: string): string {
  let trimmed = url;
  for (;;) {
    const last = trimmed.at(-1) ?? '';
    const opener = URL_BRACKET_PAIRS[last];
    if (opener !== undefined) {
      const opened = trimmed.split(opener).length - 1;
      const closed = trimmed.split(last).length - 1;
      if (closed <= opened) return trimmed;
    } else if (!TRAILING_URL_PUNCTUATION.test(last)) {
      return trimmed;
    }
    trimmed = trimmed.slice(0, -1);
  }
}

/**
 * A bare URL that follows `(`, up to the `)` closing it, or undefined when
 * none does. Links read "label (url)" where terminals lack OSC 8, and all
 * the parentheses hold is the target, its own closing punctuation included.
 */
function getParenthesizedUrl(url: string): string | undefined {
  let depth = 0;
  for (let index = 0; index < url.length; index += 1) {
    if (url[index] === '(') depth += 1;
    if (url[index] === ')') depth -= 1;
    if (depth < 0) return url.slice(0, index);
  }
  return undefined;
}

const OSC_TERMINATOR = new RegExp(`(?:${BEL}|${ESC}\\\\|${C1_ST})$`);

/** The target an OSC 8 sequence opens a link to, '' when it closes one. */
export function osc8Target(sequence: string): string | undefined {
  const introducer = [OSC8, C1_OSC8].find((prefix) =>
    sequence.startsWith(prefix)
  );
  if (introducer === undefined) return undefined;
  const body = sequence.slice(introducer.length).replace(OSC_TERMINATOR, '');
  // `params;URI`: the URI may itself hold semicolons.
  return body.slice(body.indexOf(';') + 1);
}

/** `target` as a link to open from text the user didn't write: http(s) only. */
export function getWebUrl(target: string): string | undefined {
  const url = sanitizeHyperlinkUrl(target);
  return url !== null && /^https?:/i.test(url) ? url : undefined;
}

/** The bare URLs `text` shows, as written, and the character each starts at. */
function* getBareUrls(
  text: string
): Generator<{ text: string; start: number }> {
  for (const match of text.matchAll(BARE_URL_PATTERN)) {
    yield {
      text:
        (text[match.index - 1] === '('
          ? getParenthesizedUrl(match[0])
          : undefined) ?? trimBareUrl(match[0]),
      start: match.index,
    };
  }
}

/**
 * The bare http(s) URL in `text` that its character `offset` falls in, and
 * the characters it takes, `end` excluded.
 */
export function getBareUrlAt(
  text: string,
  offset: number
): { url: string; start: number; end: number } | undefined {
  for (const { text: bare, start } of getBareUrls(text)) {
    if (offset >= start && offset < start + bare.length) {
      const url = getWebUrl(bare);
      return url === undefined
        ? undefined
        : { url, start, end: start + bare.length };
    }
  }
  return undefined;
}
