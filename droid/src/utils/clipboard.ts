/**
 * Cross-platform clipboard utilities for terminal applications
 */

import { spawn, execSync, exec, execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { promisify } from 'util';

import { SUPPORTED_IMAGE_TYPES } from '@factory/droid-core/tools/definitions/cli/constants';
import { getFactoryHomeOperationalPath } from '@factory/runtime/cli/home';
import { createConcurrencyLimiter } from '@factory/utils/promise';

import { getI18n } from '@/i18n';
import { getImageStorage, ImageStorageService } from '@/services/imageStorage';
import {
  ClipboardImageInfo,
  ImageFileDetection,
  ImagePasteResult,
} from '@/types/types';
import {
  wrapScreenPassthrough,
  wrapTmuxPassthrough,
} from '@/utils/clearTerminal';
import { SelectionCopyKind } from '@/utils/enums';
import { isWsl } from '@/utils/isWsl';
import { answersOnlyAsVt100 } from '@/utils/terminalCapabilityProbe';
import {
  queryTerminalClipboardMimeTypes,
  requestTerminalClipboardData,
  requestTerminalClipboardMimeList,
} from '@/utils/terminalClipboardProtocol';
import { getTerminalInfo, isSshSession } from '@/utils/terminalInfo';
import type { SelectionCopyResult } from '@/utils/types';
import {
  resolveWindowsPowerShellExecutable,
  withWindowsPowerShellFallback,
  withWindowsPowerShellFallbackSync,
} from '@/utils/windowsShell';

import type { execSync as execSyncType } from 'child_process';

type ExecSyncOptions = Parameters<typeof execSyncType>[1];

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

const IMAGE_FILE_EXTENSIONS = [
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.bmp',
  '.tiff',
  '.tif',
  '.webp',
] as const;
const WINDOWS_DRIVE_PATH_REGEX = /^[a-zA-Z]:\\/;
const WINDOWS_UNC_PATH_REGEX = /^\\\\/;
const WAYLAND_CLIPBOARD_TOOL_MISSING_ERROR =
  'Image paste on Wayland requires wl-paste. Install wl-clipboard and try again.';

function isExecMaxBufferError(error: unknown): boolean {
  const maybeError = error as { code?: unknown; message?: unknown };
  return (
    maybeError.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ||
    (typeof maybeError.message === 'string' &&
      maybeError.message.includes('maxBuffer'))
  );
}

function isWaylandSession(): boolean {
  return (
    process.platform === 'linux' &&
    !isWsl() &&
    Boolean(process.env.WAYLAND_DISPLAY)
  );
}

function isCommandMissingError(error: unknown): boolean {
  const maybeError = error as { code?: unknown; stderr?: unknown };
  return (
    maybeError.code === 127 ||
    (typeof maybeError.stderr === 'string' &&
      maybeError.stderr.includes('not found')) ||
    (Buffer.isBuffer(maybeError.stderr) &&
      maybeError.stderr.toString('utf8').includes('not found'))
  );
}

function buildRawImageTooLargeError(): Error {
  return new Error(
    getI18n().t('common:clipboard.imageSizeExceeds', {
      size: `>${ImageStorageService.formatFileSize(
        ImageStorageService.MAX_RAW_IMAGE_SIZE_BYTES
      )}`,
    })
  );
}

function execWindowsPowerShellSync(
  command: string,
  options: ExecSyncOptions = {}
): string | Buffer {
  return withWindowsPowerShellFallbackSync((powershellPath) =>
    execSync(command, {
      ...options,
      shell: powershellPath,
    })
  );
}

/**
 * Gets the clipboard temp directory, ensuring it exists.
 * Uses ~/.factory/temp/clipboard instead of os.tmpdir() to avoid permission issues.
 */
function getClipboardTempDir(): string {
  const tempDir = getFactoryHomeOperationalPath('temp', 'clipboard');

  if (!fs.existsSync(tempDir)) {
    fs.mkdirSync(tempDir, { recursive: true });
  }

  return tempDir;
}

/**
 * Run a multi-line PowerShell script on Windows and return its text output.
 * Passing the script as `exec`'s command with `shell: powershell` mangles it:
 * newlines must be collapsed for the shell invocation, which turns the script
 * into a single statement-separator-free line that PowerShell fails to parse.
 * -STA is required for the System.Windows.Forms clipboard APIs.
 */
async function execWindowsPowerShellScript(
  script: string
): Promise<{ stdout: string; stderr: string }> {
  if (process.platform !== 'win32') {
    // WSL: Windows PowerShell cannot read scripts from the Linux filesystem,
    // but Linux argv limits are large enough for -EncodedCommand.
    const encodedCommand = Buffer.from(script, 'utf16le').toString('base64');
    return await withWindowsPowerShellFallback((powershellPath) =>
      execFileAsync(powershellPath, [
        '-NoProfile',
        '-NonInteractive',
        '-STA',
        '-EncodedCommand',
        encodedCommand,
      ])
    );
  }

  // win32: Windows caps a command line at 32,767 characters and
  // -EncodedCommand nearly triples the script (UTF-16, then base64), so run
  // it from a temp .ps1 file and pass only the file's path.
  const scriptFile = path.join(
    getClipboardTempDir(),
    `ps-script-${Date.now()}-${Math.random().toString(36).slice(2)}.ps1`
  );
  await fs.promises.writeFile(scriptFile, script, 'utf8');
  try {
    return await withWindowsPowerShellFallback((powershellPath) =>
      execFileAsync(powershellPath, [
        '-NoProfile',
        '-NonInteractive',
        '-STA',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        scriptFile,
      ])
    );
  } finally {
    await fs.promises.unlink(scriptFile).catch(() => undefined);
  }
}

/** osascript reads a multi-line script as one `-e` argument per line. */
function osascriptLineArgs(script: string): string[] {
  return script.split('\n').flatMap((line) => ['-e', line]);
}

function isWindowsPath(filePath: string): boolean {
  return (
    WINDOWS_DRIVE_PATH_REGEX.test(filePath) ||
    WINDOWS_UNC_PATH_REGEX.test(filePath)
  );
}

function cleanPastedFilePath(text: string): string {
  let cleanPath = text.trim().replace(/^['"]|['"]$/g, '');

  if (!cleanPath) {
    return '';
  }

  if (!isWindowsPath(cleanPath)) {
    cleanPath = cleanPath.replace(/\\(.)/g, '$1');
  }

  return cleanPath;
}

function hasImageExtension(filePath: string): boolean {
  const lowerPath = filePath.toLowerCase();
  for (const ext of IMAGE_FILE_EXTENSIONS) {
    if (lowerPath.endsWith(ext)) {
      return true;
    }
  }
  return false;
}

function containsImageExtension(text: string): boolean {
  const lowerText = text.toLowerCase();
  return IMAGE_FILE_EXTENSIONS.some((ext) => lowerText.includes(ext));
}

function splitPastedFilePathTokens(text: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | undefined;
  let escaped = false;

  for (const char of text.trim()) {
    if (
      (char === ' ' || char === '\t' || char === '\n' || char === '\r') &&
      !quote &&
      !escaped
    ) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }

    current += char;

    if (escaped) {
      escaped = false;
      continue;
    }

    if (char === '\\') {
      escaped = true;
      continue;
    }

    if ((char === '"' || char === "'") && (!quote || quote === char)) {
      quote = quote ? undefined : char;
    }
  }

  if (current) {
    tokens.push(current);
  }

  return tokens;
}

function getPastedFilePathCandidates(text: string): string[] {
  return splitPastedFilePathTokens(text)
    .map(cleanPastedFilePath)
    .filter(Boolean);
}

function looksLikeSingleImageFilePath(filePath: string): boolean {
  if (!filePath.startsWith('/') && !isWindowsPath(filePath)) {
    return false;
  }

  return hasImageExtension(filePath);
}

/** An OSC 52 payload past this many bytes is cut; terminals drop larger ones. */
const OSC52_MAX_BYTES = 100_000;
/** GNU screen drops a longer DCS string, so OSC 52 passes through in pieces. */
const SCREEN_DCS_CHUNK_BYTES = 252;
/** Windows Terminal can lose an OSC 52 that closely follows another. */
const OSC52_MIN_INTERVAL_MS = 250;
/** Terminals that drop OSC 52, by TERM_PROGRAM or TERMINAL_EMULATOR. */
const OSC52_DROPPING_TERMINALS: ReadonlySet<string> = new Set([
  'Apple_Terminal',
  'JetBrains-JediTerm',
]);
// clip.exe decodes stdin by the console code page, so text past ASCII is
// read as UTF-8 by PowerShell instead.
const SET_CLIPBOARD_FROM_STDIN =
  '[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false); Set-Clipboard -Value ([Console]::In.ReadToEnd())';

type WriteViaCommand = (
  command: string,
  args: string[],
  text: string
) => Promise<boolean>;

/** `text` cut to at most {@link OSC52_MAX_BYTES} of UTF-8, between characters. */
function capUtf8(text: string): string {
  if (Buffer.byteLength(text) <= OSC52_MAX_BYTES) return text;
  let bytes = 0;
  let end = 0;
  for (const character of text) {
    bytes += Buffer.byteLength(character);
    if (bytes > OSC52_MAX_BYTES) break;
    end += character.length;
  }
  return text.slice(0, end);
}

/**
 * The OSC 52 sequence that sets the clipboard to `text`: through tmux's
 * passthrough under tmux, else in DCS pieces under GNU screen.
 */
function buildOsc52Sequence(
  text: string,
  { tmux, screen }: { tmux: boolean; screen: boolean }
): string {
  const osc = `\x1b]52;c;${Buffer.from(text).toString('base64')}\x07`;
  if (tmux) return wrapTmuxPassthrough(osc);
  if (!screen) return osc;
  let pieces = '';
  for (let start = 0; start < osc.length; start += SCREEN_DCS_CHUNK_BYTES) {
    pieces += wrapScreenPassthrough(
      osc.slice(start, start + SCREEN_DCS_CHUNK_BYTES)
    );
  }
  return pieces;
}

/**
 * Spawn a clipboard command and feed it text on stdin, resolving with
 * whether the command succeeded. Never rejects -- callers chain fallbacks.
 */
function writeTextViaCommand(
  command: string,
  args: string[],
  text: string
): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      // stdout/stderr must be ignored, not piped: wl-copy forks a background
      // daemon that inherits piped fds and keeps them open for the clipboard's
      // lifetime, so a piped 'close' event would never fire.
      const child = spawn(command, args, {
        stdio: ['pipe', 'ignore', 'ignore'],
      });
      child.on('error', () => resolve(false));
      child.on('exit', (code) => resolve(code === 0));
      child.stdin.on('error', () => {
        // EPIPE when the command is missing; 'error'/'exit' settle the outcome.
      });
      child.stdin.write(text);
      child.stdin.end();
    } catch {
      resolve(false);
    }
  });
}

/**
 * Linux-specific text clipboard write with injectable dependencies. Tries
 * wl-copy first (writing via xclip on a Wayland session only updates the
 * XWayland selection and leaves the Wayland clipboard stale, see CLI-1195),
 * then xclip, then xsel.
 */
export async function writeLinuxClipboardText(
  text: string,
  deps: {
    writeViaCommand?: WriteViaCommand;
    /** Also sets X11's primary selection, as a terminal's own selection does. */
    primary?: boolean;
  } = {}
): Promise<boolean> {
  const writeViaCommand = deps.writeViaCommand ?? writeTextViaCommand;

  if (await writeViaCommand('wl-copy', [], text)) return true;
  const x11Tools: readonly [string, string[], string[]][] = [
    ['xclip', ['-selection', 'clipboard'], ['-selection', 'primary']],
    ['xsel', ['--clipboard', '--input'], ['--primary', '--input']],
  ];
  for (const [command, clipboard, primary] of x11Tools) {
    if (await writeViaCommand(command, clipboard, text)) {
      if (deps.primary) await writeViaCommand(command, primary, text);
      return true;
    }
  }
  return false;
}

/** Sets the Windows clipboard with clip.exe, or PowerShell for text past ASCII. */
async function writeWindowsSelection(
  text: string,
  writeViaCommand: WriteViaCommand
): Promise<boolean> {
  const ascii = !/[\u0080-\uffff]/.test(text);
  if (ascii && (await writeViaCommand('clip.exe', [], text))) return true;
  const shell = await resolveWindowsPowerShellExecutable().catch(
    () => undefined
  );
  return Boolean(
    shell &&
    (await writeViaCommand(
      shell,
      ['-NoProfile', '-NonInteractive', '-Command', SET_CLIPBOARD_FROM_STDIN],
      text
    ))
  );
}

/**
 * Sets this machine's clipboard: pbcopy; clip.exe on Windows and WSL; else
 * the tools {@link writeLinuxClipboardText} tries. `selection` copies as a
 * terminal copies what is selected in it: text past ASCII through PowerShell
 * on Windows and WSL (WSL falling back to the Linux tools, as under WSLg),
 * and X11's primary selection set too.
 */
async function writeNativeClipboard(
  text: string,
  {
    platform = process.platform,
    wsl = isWsl(),
    writeViaCommand,
    selection,
  }: {
    platform?: NodeJS.Platform;
    wsl?: boolean;
    writeViaCommand: WriteViaCommand;
    selection: boolean;
  }
): Promise<boolean> {
  if (platform === 'darwin') return writeViaCommand('pbcopy', [], text);
  if (platform === 'win32' || wsl) {
    if (!selection) return writeViaCommand('clip.exe', [], text);
    if (await writeWindowsSelection(text, writeViaCommand)) return true;
    if (platform === 'win32') return false;
  }
  return writeLinuxClipboardText(text, { writeViaCommand, primary: selection });
}

let lastOsc52WriteAt = Number.NEGATIVE_INFINITY;

/**
 * Writes an OSC 52 sequence to the terminal, first waiting out what is left
 * of {@link OSC52_MIN_INTERVAL_MS} since the last one. The copy that sends
 * it waits too, so the write can never land after a later copy.
 */
async function writeOsc52Spaced(sequence: string): Promise<boolean> {
  if (!process.stdout.isTTY) return false;
  const wait = lastOsc52WriteAt + OSC52_MIN_INTERVAL_MS - performance.now();
  if (wait > 0) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, wait);
    });
  }
  lastOsc52WriteAt = performance.now();
  try {
    process.stdout.write(sequence);
    return true;
  } catch {
    return false;
  }
}

/**
 * Over SSH this machine's clipboard is not the user's, so only the terminal
 * can hand over what they copied. A Linux session with a display (X11 or
 * Wayland forwarding) still reaches the user's clipboard through its tools.
 */
function readsOnlyTerminalClipboard(): boolean {
  if (!isSshSession()) return false;
  return !(
    process.platform === 'linux' &&
    !isWsl() &&
    Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY)
  );
}

/**
 * Runs terminal clipboard reads one at a time. The terminal protocol holds a
 * single pending request and a new one cancels it, so overlapping pastes
 * would otherwise cancel each other's reads.
 */
const serializeTerminalRead = createConcurrencyLimiter(1);

/**
 * VS Code runs in a browser: code-server, or a session the Factory extension
 * marks as web. Its terminal reaches neither OSC 52 nor this machine's
 * clipboard back to the user's.
 */
export function isBrowserVscode(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.VSCODE_PROXY_URI) || env.FACTORY_VSCODE_UI_KIND === 'web';
}

interface CopyDeps {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  wsl?: boolean;
  terminal?: string;
  /** The terminal answered the startup probe only as a VT100 would. */
  vt100Only?: boolean;
  writeViaCommand?: WriteViaCommand;
  writeTerminal?: (sequence: string) => boolean | Promise<boolean>;
}

let copies: Promise<unknown> = Promise.resolve();

async function copyTextNow(
  text: string,
  deps: CopyDeps & { selection: boolean }
): Promise<SelectionCopyResult> {
  const env = deps.env ?? process.env;
  const writeViaCommand = deps.writeViaCommand ?? writeTextViaCommand;
  const characters = (value: string) => Array.from(value).length;
  const tmux = Boolean(env.TMUX);
  const tmuxLoaded =
    tmux && (await writeViaCommand('tmux', ['load-buffer', '-w', '-'], text));
  const native =
    !isSshSession(env) &&
    (await writeNativeClipboard(text, {
      platform: deps.platform,
      wsl: deps.wsl,
      writeViaCommand,
      selection: deps.selection,
    }));
  // Terminal.app on macOS 26 prints an OSC it doesn't know as text, and over
  // SSH only its probe replies give it away.
  const drops =
    OSC52_DROPPING_TERMINALS.has(deps.terminal ?? getTerminalInfo().name) ||
    (deps.vt100Only ?? answersOnlyAsVt100());
  const sent = capUtf8(text);
  // The terminal may be this machine's own, where a cut copy would replace
  // the whole one its clipboard tool just made.
  const written =
    !tmuxLoaded &&
    !drops &&
    !(native && sent !== text) &&
    (await (deps.writeTerminal ?? writeOsc52Spaced)(
      buildOsc52Sequence(sent, { tmux, screen: Boolean(env.STY) })
    ));
  // A selection's notice can say how to copy natively instead; other
  // callers keep reporting the copy by where it went.
  if (
    deps.selection &&
    isBrowserVscode(env) &&
    (native || tmuxLoaded || written)
  ) {
    return { kind: SelectionCopyKind.BrowserVscode };
  }
  if (native) {
    return { kind: SelectionCopyKind.Copied, characters: characters(text) };
  }
  if (tmuxLoaded) {
    return {
      kind: SelectionCopyKind.SentToTerminal,
      characters: characters(text),
    };
  }
  if (drops) return { kind: SelectionCopyKind.TerminalDrops };
  return written
    ? { kind: SelectionCopyKind.SentToTerminal, characters: characters(sent) }
    : { kind: SelectionCopyKind.Failed };
}

/**
 * Copies text to this machine's clipboard and to the terminal, saying where
 * it went. On this machine (no SSH) its clipboard tool copies it. The
 * terminal gets it as well, because whoever reads the TUI may be on another
 * device (SSH, Mosh, a second viewer of a shared session): under tmux by
 * loading tmux's buffer (`-w` also has tmux set the outer terminal's
 * clipboard), else by OSC 52, though not in terminals known, by name or
 * probe replies, to drop it. Each copy waits for the one before, so neither
 * a slow tool (PowerShell) nor a spaced OSC 52 ever overwrites a later one.
 */
function copyText(
  text: string,
  deps: CopyDeps & { selection: boolean }
): Promise<SelectionCopyResult> {
  const copy = copies.then(() => copyTextNow(text, deps));
  copies = copy.catch(() => undefined);
  return copy;
}

/** Copies text the user selected in the TUI, as {@link copyText} does. */
export function copySelectionText(
  text: string,
  deps: CopyDeps = {}
): Promise<SelectionCopyResult> {
  return copyText(text, { ...deps, selection: true });
}

/**
 * Copies text as {@link copyText} does, resolving with whether all of it was
 * taken: these callers have no way to say a copy was cut short.
 */
export async function copyToClipboard(
  text: string,
  deps: CopyDeps = {}
): Promise<boolean> {
  const result = await copyText(text, { ...deps, selection: false }).catch(
    () => ({ kind: SelectionCopyKind.Failed as const })
  );
  return (
    result.kind === SelectionCopyKind.Copied ||
    (result.kind === SelectionCopyKind.SentToTerminal &&
      result.characters === Array.from(text).length)
  );
}

const PLAIN_TEXT_TARGET_REGEX =
  /^(?:text\/plain(?:;.*)?|TEXT|STRING|UTF8_STRING)$/i;

/**
 * Whether a clipboard target/MIME listing offers plain text. Deliberately
 * excludes `text/html` and `text/uri-list`: a browser "Copy Image" offers
 * `image/png` + `text/html`, and that clipboard must route to the image
 * attach path rather than pasting HTML markup.
 */
function hasPlainTextTarget(targetsBlob: string): boolean {
  return targetsBlob
    .split(/\r?\n/)
    .some((line) => PLAIN_TEXT_TARGET_REGEX.test(line.trim()));
}

/**
 * Plain-text clipboard keys whose bytes decode as UTF-8, most preferred
 * first. US-ASCII is a subset but lossy, so it comes after every UTF-8 key.
 * X11's `STRING` and `TEXT` are Latin-1 or locale encoded, so they are
 * not read: callers decode the bytes as UTF-8.
 */
const UTF8_TEXT_TARGETS: readonly RegExp[] = [
  /^text\/plain$/i,
  /^text\/plain;\s*charset=(?:utf-?8|"utf-?8")$/i,
  /^UTF8_STRING$/,
  /^text\/plain;\s*charset=(?:us-ascii|"us-ascii")$/i,
];

/**
 * Text from the terminal's clipboard over OSC 5522. The types are listed
 * first: a terminal without the protocol never answers, and the list gives
 * up far sooner than a data read, which waits for the user to allow it.
 */
export async function readTerminalClipboardText(
  deps: {
    readTerminalMimeTypes?: () => Promise<string[] | null>;
    readTerminalData?: (mime: string) => Promise<Buffer | null>;
  } = {}
): Promise<Buffer | null> {
  const types = await (
    deps.readTerminalMimeTypes ?? queryTerminalClipboardMimeTypes
  )();
  let mime: string | undefined;
  for (const target of UTF8_TEXT_TARGETS) {
    mime = types?.find((type) => target.test(type));
    if (mime) break;
  }
  return mime
    ? (deps.readTerminalData ?? requestTerminalClipboardData)(mime)
    : null;
}

/**
 * Linux-specific text clipboard read with injectable dependencies. Tries
 * wl-paste first (the Wayland clipboard is authoritative on Wayland
 * sessions -- the XWayland selection can hold stale content, see CLI-1195),
 * then xclip, then xsel, then the OSC 5522 terminal clipboard protocol so
 * text paste degrades gracefully over SSH.
 *
 * IMPORTANT: the default `execCommand` uses `execAsync` (not `execSync`).
 * Node's `execSync` default stdio is `['pipe','pipe','inherit']`, so the
 * child's stderr is written straight to the user's TTY before we ever
 * reach our `catch` block. That is exactly how "Error: Can't open
 * display" / "xsel: Can't open display" leak into the user's chat over
 * SSH. `execAsync` pipes stderr and surfaces it only on the rejected
 * error object, which we intentionally discard.
 */
export async function readLinuxClipboardText(
  deps: {
    execCommand?: (cmd: string) => Promise<{ stdout: string }>;
    readTerminalText?: () => Promise<Buffer | null>;
  } = {}
): Promise<string | null> {
  const execCommand =
    deps.execCommand ??
    (async (cmd: string) => {
      const { stdout } = await execAsync(cmd);
      return { stdout: stdout.toString() };
    });
  const readTerminalText = deps.readTerminalText ?? readTerminalClipboardText;

  try {
    const { stdout } = await execCommand('wl-paste --list-types');
    if (!hasPlainTextTarget(stdout)) {
      // Image-only (or otherwise text-free) Wayland clipboard: report "no
      // text" so callers fall through to the image attach path. Never
      // consult X11 here -- that is exactly the stale source.
      return null;
    }
    const { stdout: text } = await execCommand(
      'wl-paste --no-newline --type text'
    );
    return text;
  } catch (error) {
    if (isWaylandSession() && !isCommandMissingError(error)) {
      // wl-paste ran but the clipboard is empty or unreadable. The Wayland
      // clipboard is still authoritative, so do not fall back to X11.
      return null;
    }
    // Not a Wayland session or wl-paste is missing: try the X11 tools and
    // terminal protocol fallbacks below.
  }

  try {
    const { stdout } = await execCommand('xclip -selection clipboard -o');
    return stdout;
  } catch {
    // Try xsel and the terminal protocol fallbacks below.
  }

  try {
    const { stdout } = await execCommand('xsel --clipboard --output');
    return stdout;
  } catch {
    // Fall through to the OSC 5522 fallback below.
  }

  const terminalText = await readTerminalText();
  if (terminalText && terminalText.length > 0) {
    return terminalText.toString('utf8');
  }
  return null;
}

/**
 * Read text from clipboard using system commands
 */
export async function readFromClipboard(): Promise<string | null> {
  try {
    const platform = process.platform;

    if (readsOnlyTerminalClipboard()) {
      const text = await serializeTerminalRead(() =>
        readTerminalClipboardText()
      );
      return text && text.length > 0 ? text.toString('utf8') : null;
    }

    if (platform === 'darwin') {
      const result = execSync('pbpaste', { encoding: 'utf8' });
      return result;
    }
    if (platform === 'win32' || isWsl()) {
      const result = execWindowsPowerShellSync('Get-Clipboard', {
        encoding: 'utf8',
      });
      return result.toString().trim();
    }
    return await readLinuxClipboardText();
  } catch {
    return null;
  }
}

/**
 * Map a blob of MIME-type text to the image format Droid recognises. Used by
 * wl-paste, xclip TARGETS, and the OSC 5522 MIME-list fallback.
 */
function imageFormatFromTargets(blob: string): 'png' | 'jpeg' | 'gif' | null {
  if (blob.includes('image/png')) return 'png';
  if (blob.includes('image/jpeg')) return 'jpeg';
  if (blob.includes('image/gif')) return 'gif';
  // Some terminals report only the generic `image/*` family.
  if (blob.includes('image/')) return 'png';
  return null;
}

/**
 * Probes the terminal's clipboard over OSC 5522 for an image. A terminal
 * that never answers cannot share its clipboard, so the result says how to
 * attach an image another way instead of failing silently.
 */
export async function checkTerminalClipboardForImage(
  deps: { readTerminalMimeTypes?: () => Promise<string[] | null> } = {}
): Promise<ClipboardImageInfo> {
  const types = await (
    deps.readTerminalMimeTypes ?? queryTerminalClipboardMimeTypes
  )();
  if (!types) {
    return {
      hasImage: false,
      error: getI18n().t('common:clipboard.terminalClipboardUnavailable'),
    };
  }
  const format = imageFormatFromTargets(types.join('\n'));
  return format ? { hasImage: true, format } : { hasImage: false };
}

/**
 * Linux-specific image clipboard probe with injectable dependencies so tests
 * can exercise backend fallback deterministically without relying on host
 * clipboard tooling.
 */
export async function checkClipboardForImageOnLinux(
  deps: {
    execCommand?: (cmd: string) => Promise<{ stdout: string }>;
    readTerminalMimeTypes?: () => Promise<string[]>;
  } = {}
): Promise<ClipboardImageInfo> {
  const execCommand =
    deps.execCommand ??
    (async (cmd: string) => {
      const { stdout } = await execAsync(cmd);
      return { stdout: stdout.toString() };
    });
  const readTerminalMimeTypes =
    deps.readTerminalMimeTypes ?? requestTerminalClipboardMimeList;
  let missingWaylandClipboardTool = false;

  try {
    const { stdout } = await execCommand('wl-paste --list-types');
    const format = imageFormatFromTargets(stdout);
    if (format) return { hasImage: true, format };
  } catch (error) {
    missingWaylandClipboardTool =
      isWaylandSession() && isCommandMissingError(error);
    // Try X11 and terminal protocol fallbacks below.
  }

  try {
    const { stdout } = await execCommand(
      'xclip -selection clipboard -t TARGETS -o'
    );
    const format = imageFormatFromTargets(stdout);
    if (format) return { hasImage: true, format };
  } catch {
    // Fall through to OSC 5522 fallback below.
  }

  const format = imageFormatFromTargets(
    (await readTerminalMimeTypes()).join('\n')
  );
  if (format) return { hasImage: true, format };
  return missingWaylandClipboardTool
    ? { hasImage: false, error: WAYLAND_CLIPBOARD_TOOL_MISSING_ERROR }
    : { hasImage: false };
}

/**
 * Check if clipboard contains an image
 */
export async function checkClipboardForImage(): Promise<ClipboardImageInfo> {
  try {
    const platform = process.platform;

    if (readsOnlyTerminalClipboard()) {
      return await serializeTerminalRead(() =>
        checkTerminalClipboardForImage()
      );
    }

    if (platform === 'darwin') {
      // macOS - use osascript to check clipboard type
      try {
        const { stdout } = await execAsync(
          'osascript -e "clipboard info" 2>/dev/null'
        );

        // Check for various image formats
        const hasImage = /«class (PNG|JPEG|TIFF|GIF)/.test(stdout);
        if (hasImage) {
          // Try to determine format
          if (stdout.includes('PNGf')) return { hasImage: true, format: 'png' };
          if (stdout.includes('JPEG'))
            return { hasImage: true, format: 'jpeg' };
          if (stdout.includes('TIFF'))
            return { hasImage: true, format: 'tiff' };
          if (stdout.includes('GIFf')) return { hasImage: true, format: 'gif' };
          return { hasImage: true, format: 'png' }; // Default to PNG
        }
      } catch {
        // Fall back to checking with file command
        try {
          await execAsync(
            `osascript -e 'try' -e 'set the_data to the clipboard as «class PNGf»' -e 'end try' 2>/dev/null`
          );
          return { hasImage: true, format: 'png' };
        } catch {
          return { hasImage: false };
        }
      }
    }

    if (platform === 'win32' || isWsl()) {
      try {
        const checkScript = `
          Add-Type -AssemblyName System.Windows.Forms
          Add-Type -AssemblyName System.Drawing
          $clip = [System.Windows.Forms.Clipboard]::GetDataObject()
          if ($clip.GetDataPresent([System.Windows.Forms.DataFormats]::Bitmap)) {
            $img = [System.Windows.Forms.Clipboard]::GetImage()
            if ($img) {
              $format = $img.RawFormat.Guid
              if ($format -eq [System.Drawing.Imaging.ImageFormat]::Png.Guid) {
                Write-Output "png"
              } elseif ($format -eq [System.Drawing.Imaging.ImageFormat]::Jpeg.Guid) {
                Write-Output "jpeg"
              } elseif ($format -eq [System.Drawing.Imaging.ImageFormat]::Gif.Guid) {
                Write-Output "gif"
              } elseif ($format -eq [System.Drawing.Imaging.ImageFormat]::Bmp.Guid) {
                Write-Output "bmp"
              } else {
                Write-Output "image"
              }
            } else {
              Write-Output "false"
            }
          } else {
            Write-Output "false"
          }
        `;

        const { stdout } = await execWindowsPowerShellScript(checkScript);
        const result = stdout.toString().trim();

        if (result === 'false') {
          return { hasImage: false };
        }
        if (result === 'image') {
          return { hasImage: true, format: 'png' };
        }
        return {
          hasImage: true,
          format: result as 'png' | 'jpeg' | 'gif' | 'bmp',
        };
      } catch {
        // `Get-Clipboard -Format Image` only exists in Windows PowerShell
        // 5.1 (pwsh 7 removed -Format), so use Windows.Forms here too.
        try {
          const { stdout } = await execWindowsPowerShellScript(
            'Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Clipboard]::ContainsImage()'
          );
          return stdout.toString().trim().toLowerCase() === 'true'
            ? { hasImage: true, format: 'png' }
            : { hasImage: false };
        } catch {
          return { hasImage: false };
        }
      }
    }

    // Linux (non-WSL) - try Wayland first, then X11, then OSC 5522 (the
    // Kitty/Ghostty terminal clipboard protocol).
    return await checkClipboardForImageOnLinux();
  } catch {
    return { hasImage: false };
  }
}

/** The image on the terminal's clipboard over OSC 5522, PNG preferred. */
export async function readTerminalClipboardImageBytes(
  deps: {
    readTerminalMimeTypes?: () => Promise<string[]>;
    readTerminalData?: (mime: string) => Promise<Buffer | null>;
  } = {}
): Promise<{ data: Buffer; mimeType: string } | null> {
  const terminalMimeTypes = await (
    deps.readTerminalMimeTypes ?? requestTerminalClipboardMimeList
  )();
  const preferredMime =
    terminalMimeTypes.find((mime) => mime === 'image/png') ||
    terminalMimeTypes.find((mime) => mime === 'image/jpeg') ||
    terminalMimeTypes.find((mime) => mime.startsWith('image/'));
  if (!preferredMime) return null;
  const terminalData = await (
    deps.readTerminalData ?? requestTerminalClipboardData
  )(preferredMime);
  if (terminalData && terminalData.length > 0) {
    return { data: terminalData, mimeType: preferredMime };
  }
  return null;
}

/**
 * Linux-specific image clipboard read with injectable dependencies. Tries
 * Wayland first, then X11, then OSC 5522 terminal clipboard protocol.
 */
export async function readLinuxClipboardImageBytes(
  deps: {
    execBuffer?: (
      cmd: string,
      options: { maxBuffer: number }
    ) => Promise<{ stdout: Buffer } | { stdout: string }>;
    readTerminalMimeTypes?: () => Promise<string[]>;
    readTerminalData?: (mime: string) => Promise<Buffer | null>;
  } = {}
): Promise<{ data: Buffer; mimeType: string } | null> {
  const execBuffer =
    deps.execBuffer ??
    (async (cmd: string, options: { maxBuffer: number }) => {
      const { stdout } = await execAsync(cmd, {
        encoding: 'buffer',
        maxBuffer: options.maxBuffer,
      });
      return { stdout: stdout as unknown as Buffer };
    });
  const readTerminalMimeTypes =
    deps.readTerminalMimeTypes ?? requestTerminalClipboardMimeList;
  const readTerminalData =
    deps.readTerminalData ?? requestTerminalClipboardData;

  for (const mimeType of ['image/png', 'image/jpeg'] as const) {
    try {
      const { stdout } = await execBuffer(`wl-paste --type ${mimeType}`, {
        maxBuffer: ImageStorageService.MAX_RAW_IMAGE_SIZE_BYTES,
      });
      const data =
        stdout instanceof Buffer
          ? stdout
          : Buffer.from(String(stdout), 'binary');
      if (data.length > 0) return { data, mimeType };
    } catch (error) {
      if (isExecMaxBufferError(error)) {
        throw buildRawImageTooLargeError();
      }
      // Try the next backend for this MIME.
    }

    try {
      const { stdout } = await execBuffer(
        `xclip -selection clipboard -t ${mimeType} -o`,
        { maxBuffer: ImageStorageService.MAX_RAW_IMAGE_SIZE_BYTES }
      );
      const data =
        stdout instanceof Buffer
          ? stdout
          : Buffer.from(String(stdout), 'binary');
      if (data.length > 0) return { data, mimeType };
    } catch (error) {
      if (isExecMaxBufferError(error)) {
        throw buildRawImageTooLargeError();
      }
      // Try the next MIME, then fall through to the terminal protocol.
    }
  }

  return readTerminalClipboardImageBytes({
    readTerminalMimeTypes,
    readTerminalData,
  });
}

/**
 * Paste image from clipboard
 */
export async function pasteImageFromClipboard(): Promise<ImagePasteResult> {
  try {
    const platform = process.platform;
    let imageData: Buffer | null = null;
    let mimeType = 'image/png';

    if (readsOnlyTerminalClipboard()) {
      const terminalResult = await serializeTerminalRead(() =>
        readTerminalClipboardImageBytes()
      );
      if (!terminalResult) {
        return {
          success: false,
          error: getI18n().t('common:clipboard.failedToExtract'),
        };
      }
      imageData = terminalResult.data;
      mimeType = terminalResult.mimeType;
    } else if (platform === 'darwin') {
      // macOS - use pngpaste if available
      const tempFile = path.join(
        getClipboardTempDir(),
        `clipboard-${Date.now()}.png`
      );

      try {
        // First try pngpaste (more reliable for clipboard images)
        try {
          await execFileAsync('pngpaste', [tempFile]);
          imageData = await fs.promises.readFile(tempFile);
          mimeType = 'image/png';

          try {
            await fs.promises.unlink(tempFile);
          } catch {
            // Ignore cleanup errors
          }
        } catch {
          // Fallback to osascript - try reading in original format first
          await new Promise((resolve) => {
            setTimeout(resolve, 50);
          });

          // Check what formats are available in clipboard
          const infoResult = await execAsync(`osascript -e 'clipboard info'`);

          let format = 'PNGf'; // default
          let extension = 'png';

          if (infoResult.stdout.includes('JPEG')) {
            format = 'JPEG';
            extension = 'jpg';
            mimeType = 'image/jpeg';
          } else if (infoResult.stdout.includes('TIFF')) {
            format = 'TIFF';
            extension = 'tiff';
            mimeType = 'image/tiff';
          }

          const formatTempFile = path.join(
            getClipboardTempDir(),
            `clipboard-${Date.now()}.${extension}`
          );

          const script = `
            set img_data to the clipboard as «class ${format}»
            set the_file to open for access POSIX file "${formatTempFile}" with write permission
            write img_data to the_file
            close access the_file
          `;

          await execFileAsync('osascript', osascriptLineArgs(script));

          // Read the file
          imageData = await fs.promises.readFile(formatTempFile);

          // Clean up temp file
          try {
            await fs.promises.unlink(formatTempFile);
          } catch {
            // Ignore cleanup errors
          }
        }
      } catch {
        // Try TIFF format as fallback
        try {
          const tiffScript = `
            set tiff_data to the clipboard as TIFF picture
            set the_file to open for access POSIX file "${tempFile}" with write permission
            write tiff_data to the_file
            close access the_file
          `;

          await execFileAsync('osascript', osascriptLineArgs(tiffScript));
          imageData = await fs.promises.readFile(tempFile);
          mimeType = 'image/tiff';

          try {
            await fs.promises.unlink(tempFile);
          } catch {
            // Ignore cleanup errors
          }
        } catch {
          return {
            success: false,
            error: getI18n().t('common:clipboard.failedToExtract'),
          };
        }
      }
    } else if (platform === 'win32') {
      // Windows - Enhanced PowerShell implementation with multiple format support
      try {
        // Generate unique temp file name
        const timestamp = Date.now();
        const tempDir = getClipboardTempDir();

        // PowerShell script that handles multiple image formats
        const saveScript = `
          Add-Type -AssemblyName System.Windows.Forms
          Add-Type -AssemblyName System.Drawing
          
          try {
            $clip = [System.Windows.Forms.Clipboard]::GetDataObject()
            
            if ($clip.GetDataPresent([System.Windows.Forms.DataFormats]::Bitmap)) {
              $img = [System.Windows.Forms.Clipboard]::GetImage()
              
              if ($img) {
                # Determine the best format to save
                $format = $img.RawFormat.Guid
                $extension = "png"
                $imgFormat = [System.Drawing.Imaging.ImageFormat]::Png
                
                if ($format -eq [System.Drawing.Imaging.ImageFormat]::Jpeg.Guid) {
                  $extension = "jpg"
                  $imgFormat = [System.Drawing.Imaging.ImageFormat]::Jpeg
                } elseif ($format -eq [System.Drawing.Imaging.ImageFormat]::Gif.Guid) {
                  $extension = "gif"
                  $imgFormat = [System.Drawing.Imaging.ImageFormat]::Gif
                } elseif ($format -eq [System.Drawing.Imaging.ImageFormat]::Bmp.Guid) {
                  # Convert BMP to PNG for better compression
                  $extension = "png"
                  $imgFormat = [System.Drawing.Imaging.ImageFormat]::Png
                }
                
                $filePath = "${tempDir}\\clipboard-${timestamp}.$extension"
                
                # Save with appropriate format
                $img.Save($filePath, $imgFormat)
                
                # Output the saved file path and format
                Write-Output "$filePath|$extension"
                
                # Clean up
                $img.Dispose()
                exit 0
              } else {
                Write-Error "No image found"
                exit 1
              }
            } elseif ($clip.GetDataPresent("PNG") -or $clip.GetDataPresent("DeviceIndependentBitmap")) {
              # Handle other image data formats
              $data = $clip.GetData("DeviceIndependentBitmap")
              if ($data) {
                # Convert DIB to image
                $stream = [System.IO.MemoryStream]::new($data)
                $img = [System.Drawing.Image]::FromStream($stream)
                $filePath = "${tempDir}\\clipboard-${timestamp}.png"
                $img.Save($filePath, [System.Drawing.Imaging.ImageFormat]::Png)
                Write-Output "$filePath|png"
                $img.Dispose()
                $stream.Dispose()
                exit 0
              } else {
                Write-Error "Could not retrieve image data"
                exit 1
              }
            } else {
              Write-Error "No image in clipboard"
              exit 1
            }
          } catch {
            Write-Error $_.Exception.Message
            exit 1
          }
        `;

        const { stdout, stderr } =
          await execWindowsPowerShellScript(saveScript);

        if (stderr && stderr.includes('No image')) {
          return {
            success: false,
            error: getI18n().t('common:clipboard.noImageFound'),
          };
        }

        // Parse the output to get file path and format
        const output = stdout.toString().trim();
        const [filePath, format] = output.split('|');

        if (!filePath || !fs.existsSync(filePath)) {
          return {
            success: false,
            error: getI18n().t('common:clipboard.failedToSave'),
          };
        }

        // Read the saved image
        imageData = await fs.promises.readFile(filePath);

        // Set appropriate MIME type
        switch (format) {
          case 'jpg':
          case 'jpeg':
            mimeType = 'image/jpeg';
            break;
          case 'gif':
            mimeType = 'image/gif';
            break;
          case 'bmp':
            mimeType = 'image/bmp';
            break;
          default:
            mimeType = 'image/png';
        }

        // Clean up temp file
        try {
          await fs.promises.unlink(filePath);
        } catch {
          // Ignore cleanup errors
        }
      } catch (_error) {
        // Fallback to simpler implementation if the enhanced version fails
        try {
          const tempFile = path.join(
            getClipboardTempDir(),
            `clipboard-${Date.now()}.png`
          );
          // Windows.Forms instead of `Get-Clipboard -Format Image`, which
          // only exists in Windows PowerShell 5.1 (pwsh 7 removed -Format).
          const fallbackScript = `
            Add-Type -AssemblyName System.Windows.Forms
            Add-Type -AssemblyName System.Drawing
            $img = [System.Windows.Forms.Clipboard]::GetImage()
            if ($img) {
              $img.Save('${tempFile}', [System.Drawing.Imaging.ImageFormat]::Png)
              $img.Dispose()
              Write-Output 'OK'
            } else {
              Write-Error 'No image'
              exit 1
            }
          `;
          await execWindowsPowerShellScript(fallbackScript);

          if (fs.existsSync(tempFile)) {
            imageData = await fs.promises.readFile(tempFile);
            mimeType = 'image/png';

            try {
              await fs.promises.unlink(tempFile);
            } catch {
              // Ignore cleanup errors
            }
          } else {
            return {
              success: false,
              error: getI18n().t('common:clipboard.noImageFound'),
            };
          }
        } catch {
          return {
            success: false,
            error: getI18n().t('common:clipboard.failedToExtractCopy'),
          };
        }
      }
    } else {
      // Linux - try native clipboard tools first, then OSC 5522 terminal
      // clipboard protocol for SSH / terminal-mediated reads.
      const linuxResult = await readLinuxClipboardImageBytes();
      if (!linuxResult) {
        return {
          success: false,
          error: getI18n().t('common:clipboard.failedToExtract'),
        };
      }
      imageData = linuxResult.data;
      mimeType = linuxResult.mimeType;
    }

    if (!imageData) {
      return {
        success: false,
        error: getI18n().t('common:clipboard.noImageData'),
      };
    }

    // Only a restricted set of image types are supported for chat attachments
    if (
      !SUPPORTED_IMAGE_TYPES.includes(
        mimeType as (typeof SUPPORTED_IMAGE_TYPES)[number]
      )
    ) {
      return {
        success: false,
        error: getI18n().t('common:clipboard.unsupportedFormat', {
          mimeType,
          supported: SUPPORTED_IMAGE_TYPES.join(', '),
        }),
      };
    }

    // Validate raw image size before compression (guard against huge files)
    if (!ImageStorageService.validateRawImageSize(imageData.length)) {
      return {
        success: false,
        error: getI18n().t('common:clipboard.imageSizeExceeds', {
          size: ImageStorageService.formatFileSize(imageData.length),
        }),
      };
    }

    // Save image to storage
    const image = await getImageStorage().saveImage(
      imageData,
      undefined,
      mimeType
    );

    return {
      success: true,
      image,
    };
  } catch (error) {
    return {
      success: false,
      error:
        error instanceof Error
          ? error.message
          : getI18n().t('common:clipboard.unknownError'),
    };
  }
}

/**
 * Quick synchronous check if text looks like an image file path
 * Does not verify file existence - use detectImageFilePath for full validation
 */
export function looksLikeImageFilePath(text: string): boolean {
  if (!containsImageExtension(text)) {
    return false;
  }

  const cleanPath = cleanPastedFilePath(text);
  if (cleanPath && looksLikeSingleImageFilePath(cleanPath)) {
    return true;
  }

  const candidates = getPastedFilePathCandidates(text);
  if (candidates.length === 0) {
    return false;
  }

  return candidates.every(looksLikeSingleImageFilePath);
}

/**
 * Detect if a text string is a valid image file path
 * Performs full validation including file existence and size
 */
export async function detectImageFilePath(
  text: string
): Promise<ImageFileDetection> {
  const cleanPath = cleanPastedFilePath(text);

  if (!cleanPath) {
    return { isImageFile: false };
  }

  if (!hasImageExtension(cleanPath)) {
    return { isImageFile: false };
  }

  // Check file exists and is accessible
  try {
    const stats = await fs.promises.stat(cleanPath);
    if (!stats.isFile()) {
      return {
        isImageFile: false,
        error: getI18n().t('common:clipboard.notAFile'),
      };
    }

    // Restrict supported formats for attachments to JPEG and PNG
    const ext = path.extname(cleanPath).toLowerCase();
    const isSupportedExt = ext === '.png' || ext === '.jpg' || ext === '.jpeg';
    if (!isSupportedExt) {
      return {
        isImageFile: true,
        path: cleanPath,
        error: getI18n().t('common:clipboard.unsupportedImageFormat'),
      };
    }

    // 5. Check raw file size (20MB limit before compression)
    if (!ImageStorageService.validateRawImageSize(stats.size)) {
      return {
        isImageFile: false,
        error: getI18n().t('common:clipboard.imageSizeExceeds', {
          size: ImageStorageService.formatFileSize(stats.size),
        }),
      };
    }

    return { isImageFile: true, path: cleanPath };
  } catch {
    // File doesn't exist or not accessible
    return { isImageFile: false };
  }
}

/**
 * Detect if pasted text contains one or more valid image file paths.
 */
export async function detectImageFilePaths(
  text: string
): Promise<ImageFileDetection[]> {
  if (!containsImageExtension(text)) {
    return [{ isImageFile: false }];
  }

  const candidates = getPastedFilePathCandidates(text);

  if (candidates.length === 0) {
    return [{ isImageFile: false }];
  }

  if (candidates.length > 1) {
    if (candidates.every(looksLikeSingleImageFilePath)) {
      return Promise.all(
        candidates.map((candidate) => detectImageFilePath(candidate))
      );
    }

    const cleanPath = cleanPastedFilePath(text);
    if (!looksLikeSingleImageFilePath(cleanPath)) {
      return [{ isImageFile: false }];
    }
  }

  return [await detectImageFilePath(text)];
}

/**
 * Load an image from a file path
 */
export async function loadImageFromFile(
  filePath: string
): Promise<ImagePasteResult> {
  try {
    const imageData = await fs.promises.readFile(filePath);

    // Determine MIME type from extension
    const ext = path.extname(filePath).toLowerCase().slice(1);
    const mimeType = `image/${ext === 'jpg' ? 'jpeg' : ext}`;

    // Use existing imageStorage service
    const image = await getImageStorage().saveImage(
      imageData,
      path.basename(filePath),
      mimeType
    );

    return { success: true, image };
  } catch (error) {
    return {
      success: false,
      error:
        error instanceof Error
          ? error.message
          : getI18n().t('common:clipboard.failedToLoadImage'),
    };
  }
}
