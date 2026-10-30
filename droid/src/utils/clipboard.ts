/**
 * Cross-platform clipboard utilities for terminal applications
 */

import { spawn, execSync, exec } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { promisify } from 'util';

import { SUPPORTED_IMAGE_TYPES } from '@factory/droid-core/tools/definitions/cli/constants';
import { getFactoryHomeOperationalPath } from '@factory/runtime/cli/home';

import { getI18n } from '@/i18n';
import { getImageStorage, ImageStorageService } from '@/services/imageStorage';
import {
  ClipboardImageInfo,
  ImageFileDetection,
  ImagePasteResult,
} from '@/types/types';
import { isWsl } from '@/utils/isWsl';
import {
  requestTerminalClipboardData,
  requestTerminalClipboardMimeList,
} from '@/utils/terminalClipboardProtocol';
import {
  withWindowsPowerShellFallback,
  withWindowsPowerShellFallbackSync,
} from '@/utils/windowsShell';

import type { exec as execType, execSync as execSyncType } from 'child_process';

type ExecAsyncOptions = Parameters<typeof execType>[1];
type ExecSyncOptions = Parameters<typeof execSyncType>[1];

const execAsync = promisify(exec);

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
 * Run a multi-line PowerShell script on Windows.
 * Passing the script as `exec`'s command with `shell: powershell` mangles it:
 * newlines must be collapsed for the shell invocation, which turns the script
 * into a single statement-separator-free line that PowerShell fails to parse.
 * -STA is required for the System.Windows.Forms clipboard APIs.
 */
async function execWindowsPowerShellScript(
  script: string,
  options: ExecAsyncOptions = {}
): Promise<{ stdout: string | Buffer; stderr: string | Buffer }> {
  if (process.platform !== 'win32') {
    // WSL: Windows PowerShell cannot read scripts from the Linux filesystem,
    // but Linux argv limits are large enough for -EncodedCommand.
    const encodedCommand = Buffer.from(script, 'utf16le').toString('base64');
    return withWindowsPowerShellFallback(
      (powershellPath) =>
        execAsync(
          `${powershellPath} -NoProfile -NonInteractive -STA -EncodedCommand ${encodedCommand}`,
          options
        ) as Promise<{ stdout: string | Buffer; stderr: string | Buffer }>
    );
  }

  // win32: -EncodedCommand can exceed the ~8k cmd.exe command-line limit for
  // longer scripts, so run from a temp .ps1 file instead.
  const scriptFile = path.join(
    getClipboardTempDir(),
    `ps-script-${Date.now()}-${Math.random().toString(36).slice(2)}.ps1`
  );
  await fs.promises.writeFile(scriptFile, script, 'utf8');
  try {
    return await withWindowsPowerShellFallback(
      (powershellPath) =>
        execAsync(
          `${powershellPath} -NoProfile -NonInteractive -STA -ExecutionPolicy Bypass -File "${scriptFile}"`,
          options
        ) as Promise<{ stdout: string | Buffer; stderr: string | Buffer }>
    );
  } finally {
    await fs.promises.unlink(scriptFile).catch(() => undefined);
  }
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

/**
 * Copy text via OSC 52 terminal escape sequence.
 * Works over SSH when the terminal emulator supports it (VSCode, iTerm2,
 * kitty, alacritty, WezTerm, Windows Terminal, Ghostty, etc.).
 * Returns true optimistically -- there is no ACK mechanism.
 */
function copyViaOsc52(text: string): boolean {
  try {
    if (!process.stdout.isTTY) {
      return false;
    }
    const encoded = Buffer.from(text).toString('base64');
    process.stdout.write(`\x1b]52;c;${encoded}\x07`);
    return true;
  } catch {
    return false;
  }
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
 * then xclip, then xsel, then OSC 52.
 */
export async function writeLinuxClipboardText(
  text: string,
  deps: {
    writeViaCommand?: (
      command: string,
      args: string[],
      value: string
    ) => Promise<boolean>;
    writeViaOsc52?: (value: string) => boolean;
  } = {}
): Promise<boolean> {
  const writeViaCommand = deps.writeViaCommand ?? writeTextViaCommand;
  const writeViaOsc52 = deps.writeViaOsc52 ?? copyViaOsc52;

  if (await writeViaCommand('wl-copy', [], text)) return true;
  if (await writeViaCommand('xclip', ['-selection', 'clipboard'], text)) {
    return true;
  }
  if (await writeViaCommand('xsel', ['--clipboard', '--input'], text)) {
    return true;
  }
  return writeViaOsc52(text);
}

/**
 * Copy text to clipboard using system commands
 */
export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    const platform = process.platform;

    if (platform === 'darwin') {
      return await writeTextViaCommand('pbcopy', [], text);
    }
    if (platform === 'win32' || isWsl()) {
      return await writeTextViaCommand('clip.exe', [], text);
    }
    return await writeLinuxClipboardText(text);
  } catch {
    return false;
  }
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
  const readTerminalText =
    deps.readTerminalText ?? (() => requestTerminalClipboardData('text/plain'));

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

  const terminalMimeTypes = await readTerminalMimeTypes();
  const preferredMime =
    terminalMimeTypes.find((mime) => mime === 'image/png') ||
    terminalMimeTypes.find((mime) => mime === 'image/jpeg') ||
    terminalMimeTypes.find((mime) => mime.startsWith('image/'));
  if (!preferredMime) return null;
  const terminalData = await readTerminalData(preferredMime);
  if (terminalData && terminalData.length > 0) {
    return { data: terminalData, mimeType: preferredMime };
  }
  return null;
}

/**
 * Paste image from clipboard
 */
export async function pasteImageFromClipboard(): Promise<ImagePasteResult> {
  try {
    const platform = process.platform;
    let imageData: Buffer | null = null;
    let mimeType = 'image/png';

    if (platform === 'darwin') {
      // macOS - use pngpaste if available
      const tempFile = path.join(
        getClipboardTempDir(),
        `clipboard-${Date.now()}.png`
      );

      try {
        // First try pngpaste (more reliable for clipboard images)
        try {
          await execAsync(`pngpaste "${tempFile}"`);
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

          await execAsync(`osascript -e '${script.replace(/\n/g, "' -e '")}'`);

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

          await execAsync(
            `osascript -e '${tiffScript.replace(/\n/g, "' -e '")}'`
          );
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

        const { stdout, stderr } = await execWindowsPowerShellScript(
          saveScript,
          { encoding: 'utf8' }
        );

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
